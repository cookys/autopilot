'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Acceptance sets TMPDIR inside the worktree. A protected home created there is a
// descendant of the repo, so `find .` in a repo script looks like a config-dir read.
// Keep the suite temp outside the worktree; assertions are unchanged.
// The suite temp must stay OUT of the repo: a protected home under the repo makes
// `find .` in a repo script look like a config-dir read. Acceptance sets TMPDIR inside
// the worktree; its parent is not writable in every sandbox, so fall back to the system
// temp (when it lies outside the repo) and only then to an in-repo scratch dir.
const repoRoot = fs.realpathSync(process.cwd());
// A candidate may not exist yet; judge it by its nearest existing ancestor.
const outsideRepo = (c) => {
  let cur = c;
  for (let i = 0; i < 64; i++) {
    try {
      const r = fs.realpathSync(cur);
      return r !== repoRoot && !r.startsWith(`${repoRoot}${path.sep}`);
    } catch { cur = path.dirname(cur); }
  }
  return false;
};
const writable = (c) => { try { fs.accessSync(c, fs.constants.W_OK); return true; } catch { return false; } };
const scratchBase = path.join(repoRoot, '.scratch');
// Prefer an outside-repo base in this order; the in-repo scratch dir is the last resort
// (with it, the repo-script runs below can see the fixture home and legitimately deny).
let tempBase = [path.resolve(repoRoot, '..'), os.tmpdir(), '/tmp'].filter(outsideRepo).find(writable) || scratchBase;
fs.mkdirSync(tempBase, { recursive: true });
fs.mkdirSync(os.tmpdir(), { recursive: true }); // tests below mkdtemp under os.tmpdir() directly
const temp = fs.mkdtempSync(path.join(tempBase, 'claude-home-guard-'));
// A scan base that is a SIBLING of the suite temp: never an ancestor of a protected home,
// so `find ${scanBase} …` stays allowed wherever the temp itself lives (with TMPDIR=/tmp
// the temp sits under /tmp and a /tmp-prefixed scan WOULD be an ancestor scan).
const scanBase = fs.mkdtempSync(path.join(tempBase, 'guard-scan-'));
// The write-glob cap treats any path containing "claud" as config-anchored (fail closed
// past 256 entries), and a seat TMPDIR may itself carry "claude" (namespace …--claude).
// The disjoint-dir cases below must be disjoint in the guard's eyes too, so they build
// under a claud-free base; /tmp is outside every protected home this suite creates.
const disjointBase = /claud/i.test(tempBase) ? '/tmp' : tempBase;
const home = path.join(temp, 'homes', 'seat');
const operator = path.join(temp, 'homes', 'operator');
const cwd = path.join(temp, 'project');
fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
fs.mkdirSync(path.join(operator, '.claude'), { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
const ownHash = cwd.replace(/[^a-zA-Z0-9]/g, '-');
const env = { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), CLAUDE_PROJECT_DIR: cwd };
process.env.AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS = '*';
const { handle, expand, isPlainNameFind, bashDecision, extractPathCandidates } = require('./claude-home-read-guard.js');
function call(tool_name, tool_input, extraEnv = {}, cwdOverride = cwd, guard = handle) {
  const old = {};
  const merged = { ...env, ...extraEnv };
  const keys = new Set([...Object.keys(merged), 'CLAUDE_CONFIG_DIR']);
  for (const k of keys) old[k] = process.env[k];
  for (const [k, v] of Object.entries(merged)) process.env[k] = v;
  if (!Object.prototype.hasOwnProperty.call(extraEnv, 'CLAUDE_CONFIG_DIR')) delete process.env.CLAUDE_CONFIG_DIR;
  try { return guard({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: cwdOverride }); }
  finally { for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
}
function denied(result) { assert.equal(result?.hookSpecificOutput?.permissionDecision, 'deny'); }
function allowed(result) { assert.equal(result, null); }

function counterFixture(filename, source) {
  const dir = fs.mkdtempSync(path.join(temp, 'counter-'));
  const profile = path.join(dir, 'profile');
  const projects = path.join(profile, 'projects');
  const own = path.join(projects, ownHash);
  fs.mkdirSync(own, { recursive: true });
  const file = path.join(own, 'one.jsonl');
  fs.writeFileSync(file, '{}');
  const script = path.join(dir, filename);
  fs.writeFileSync(script, source);
  const pins = { 'seat-ctx': require('node:crypto').createHash('sha256').update(source).digest('hex') };
  const run = command => call('Bash', { command }, { CLAUDE_CONFIG_DIR: profile }, cwd, p => handle(p, pins));
  const base = `node ${script} --transcripts ${file}`;
  return { projects, own, file, script, pins, run, base };
}

const counterSource = `require('fs').readFileSync('${home}/.claude/settings.json');`;

test('guardtool4 accepts seat-ctx.js with the seat-ctx pin', () => {
  const { run, base } = counterFixture('seat-ctx.js', counterSource);
  allowed(run(base));
});

test('guardtool4 checks the digest of a counter referencing the default config directory', () => {
  const source = `require('fs').readdirSync('${home}/.claude');`;
  const { script, run, base } = counterFixture('seat-ctx.js', source);
  allowed(run(base));
  fs.writeFileSync(script, source.replace('fs', 'Fs'));
  denied(run(base));
});

test('guardtool3 registered counter reads one own transcript', () => {
  const source = counterSource;
  const { projects, own, file, script, pins, run, base } = counterFixture('seat-ctx', source);
  const other = path.join(projects, '-other', 'two.jsonl');
  fs.mkdirSync(path.dirname(other));
  fs.writeFileSync(other, '{}');
  const link = path.join(own, 'link.jsonl');
  fs.symlinkSync(other, link);
  for (const target of [other, own, own + '/*.jsonl', link, own + '/missing.jsonl']) {
    denied(run(`node ${script} --transcripts ${target}`));
  }
  for (const suffix of ['; cat x', ' && cat x', ' | cat', '\ncat x', ' > x', ' &',
    ` --transcripts ${file}`, ` --also-transcripts ${file}`, ' --out-dir x',
    ' --seat $USER', ' --hours $(date)', ' --days', ' --now a:b']) {
    denied(run(base + suffix));
  }
  denied(run('X=1 ' + base));
  denied(run('NODE_OPTIONS=--trace-warnings ' + base));
  const { registeredCounter } = require('./claude-home-read-guard.js');
  assert.equal(registeredCounter(base.replace('node ', 'node -r x.js '), script, { cwd }, pins), false);
  fs.writeFileSync(path.join(cwd, 'x.js'), source);
  denied(run(base.replace('node ', 'node -r x.js ')));
  fs.unlinkSync(path.join(cwd, 'x.js'));
  denied(run(`node ${script} --json`));
  fs.writeFileSync(script, source + ' ');
  denied(run(base));
  fs.writeFileSync(script, source);
  fs.renameSync(script, script + '.real');
  fs.symlinkSync(script + '.real', script);
  denied(run(base));
  fs.unlinkSync(script);
  fs.renameSync(script + '.real', script);

  allowed(run(base));
  allowed(run(base + ' --line'));
  allowed(run(`node ${script} unused --days 30 --transcripts ${file}`));
  allowed(run(base + ' --json --seat a-1_b.c --hours 1 --now 123'));
  fs.renameSync(projects, projects + '-store');
  fs.symlinkSync(projects + '-store', projects);
  allowed(run(base));
});

test('guarddays registered counter: multi-file and recent-days', () => {
  const { projects, own, file, script, pins, run, base } = counterFixture('seat-ctx', counterSource);
  const profile = path.dirname(projects);
  const runP = (command, extra, cwdOverride = cwd) => call('Bash', { command }, { CLAUDE_CONFIG_DIR: profile }, cwdOverride, p => handle({ ...p, ...extra }, pins));
  const sess = path.join(own, 'sess1.jsonl');
  fs.writeFileSync(sess, '{}');
  const two = path.join(own, 'two.jsonl');
  fs.writeFileSync(two, '{}');
  const subDir = path.join(own, 'sess1', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const agent = path.join(subDir, 'agent-abc.jsonl');
  fs.writeFileSync(agent, '{}');
  const otherDir = path.join(projects, '-other');
  fs.mkdirSync(otherDir, { recursive: true });
  const otherFile = path.join(otherDir, 'other.jsonl');
  fs.writeFileSync(otherFile, '{}');
  const tp = { transcript_path: sess, session_id: 'sess1' };
  const multi = `node ${script} --transcripts ${file} --transcripts ${two}`;
  // 1-2 multi allow
  allowed(runP(multi, tp));
  allowed(runP(`node ${script} --transcripts ${file} --also-transcripts ${two} --also-transcripts ${agent}`, tp));
  // 3 recent allow
  allowed(runP(`node ${script} --recent-days 7`, tp));
  allowed(runP(`node ${script} unused --recent-days 7 --json`, tp));
  allowed(runP(`node ${script} --recent-days 1`, tp));
  allowed(runP(`node ${script} --recent-days 30 --seat a --now 123 --line`, tp));
  // 4 cwd elsewhere, transcript_path still own
  const otherRepo = fs.mkdtempSync(path.join(temp, 'other-repo-'));
  allowed(runP(`node ${script} --recent-days 7`, tp, otherRepo));
  // 5 single with and without transcript_path
  allowed(runP(base, tp));
  allowed(run(base));
  // 6 other seat first / last
  denied(runP(`node ${script} --transcripts ${otherFile} --transcripts ${two}`, tp));
  denied(runP(`node ${script} --transcripts ${file} --transcripts ${otherFile}`, tp));
  // 7 config-dir file, and .jsonl fake inside config dir
  const settings = path.join(profile, 'settings.json');
  fs.writeFileSync(settings, '{}');
  denied(runP(`node ${script} --transcripts ${file} --also-transcripts ${settings}`, tp));
  const fake = path.join(profile, 'fake.jsonl');
  fs.writeFileSync(fake, '{}');
  denied(runP(`node ${script} --transcripts ${file} --also-transcripts ${fake}`, tp));
  // 8 symlink file and symlink subagents dir
  const linkFile = path.join(own, 'link2.jsonl');
  fs.symlinkSync(otherFile, linkFile);
  denied(runP(`node ${script} --transcripts ${file} --also-transcripts ${linkFile}`, tp));
  const otherSub = path.join(otherDir, 'sessX', 'subagents');
  fs.mkdirSync(otherSub, { recursive: true });
  const otherAgent = path.join(otherSub, 'agent-evil.jsonl');
  fs.writeFileSync(otherAgent, '{}');
  const linkSub = path.join(own, 'sessX');
  fs.mkdirSync(linkSub, { recursive: true });
  fs.symlinkSync(otherSub, path.join(linkSub, 'subagents'));
  denied(runP(`node ${script} --transcripts ${file} --also-transcripts ${path.join(linkSub, 'subagents', 'agent-evil.jsonl')}`, tp));
  // 9 cwd is other repo, multi includes that other project's file
  const otherHash = otherRepo.replace(/[^a-zA-Z0-9]/g, '-');
  const otherProj = path.join(projects, otherHash);
  fs.mkdirSync(otherProj, { recursive: true });
  const otherProjFile = path.join(otherProj, 'x.jsonl');
  fs.writeFileSync(otherProjFile, '{}');
  denied(runP(`node ${script} --transcripts ${file} --also-transcripts ${otherProjFile}`, tp, otherRepo));
  // 10 fingerprint mismatch (extra space) for both shapes
  fs.writeFileSync(script, counterSource + ' ');
  denied(runP(multi, tp));
  denied(runP(`node ${script} --recent-days 7`, tp));
  fs.writeFileSync(script, counterSource);
  // 11 directory / glob / forbidden options for both shapes
  denied(runP(`node ${script} --transcripts ${file} --also-transcripts ${own}`, tp));
  denied(runP(`node ${script} --transcripts ${file} --also-transcripts ${own}/*.jsonl`, tp));
  denied(runP(`node ${script} --recent-days 7 --repo x`, tp));
  denied(runP(multi + ' --old-repo x', tp));
  denied(runP(multi + ' --out-dir x', tp));
  denied(runP(`node ${script} --recent-days 7 --out-dir x`, tp));
  // 12 chained / prefixed for both shapes
  for (const suffix of ['; cat x', ' && cat x', ' | cat', '\ncat x', ' > x', ' &']) {
    denied(runP(multi + suffix, tp));
    denied(runP(`node ${script} --recent-days 7` + suffix, tp));
  }
  denied(runP('X=1 ' + multi, tp));
  denied(runP(`X=1 node ${script} --recent-days 7`, tp));
  // 13 bad N, duplicate, mutual exclusion
  for (const bad of ['0', '31', '07', '1.5', '-1', '$N']) denied(runP(`node ${script} --recent-days ${bad}`, tp));
  denied(runP(`node ${script} --recent-days`, tp));
  denied(runP(`node ${script} --recent-days 7 --recent-days 7`, tp));
  denied(runP(`node ${script} --recent-days 7 --transcripts ${file}`, tp));
  denied(runP(`node ${script} --recent-days 7 --also-transcripts ${two}`, tp));
  denied(runP(`node ${script} --recent-days 7 --days 3`, tp));
  denied(runP(`node ${script} --recent-days 7 --hours 3`, tp));
  // 14 transcript_path problems
  denied(runP(`node ${script} --recent-days 7`, {}));
  allowed(runP(`node ${script} --recent-days 7`, { transcript_path: sess }));
  const tpLink = path.join(own, 'tplink.jsonl');
  fs.symlinkSync(sess, tpLink);
  denied(runP(`node ${script} --recent-days 7`, { transcript_path: tpLink, session_id: 'tplink' }));
  const notProj = path.join(temp, 'notprojects', 'sess1.jsonl');
  fs.mkdirSync(path.dirname(notProj), { recursive: true });
  fs.writeFileSync(notProj, '{}');
  denied(runP(`node ${script} --recent-days 7`, { transcript_path: notProj, session_id: 'sess1' }));
  denied(runP(`node ${script} --recent-days 7`, { transcript_path: sess, session_id: 'different' }));
});

test('guarddoc1 setsid wrapper and subshell', async (t) => {
  const repo = fs.mkdtempSync(path.join(cwd, 'guarddoc1-'));
  fs.mkdirSync(path.join(repo, 'tests'));
  fs.mkdirSync(path.join(repo, 'bin'));
  fs.writeFileSync(path.join(repo, 'tests/seat-launch.bats'), `echo x > ${home}/.claude/settings.json\n`);
  fs.writeFileSync(path.join(repo, 'bin/gate-run.sh'), '#!/bin/bash\nargs="$*"\nssh build-host "$args"\n');
  const run = command => call('Bash', { command: `cd ${repo}; ${command}` });
  const script = 'bash tests/seat-launch.bats';
  const edit = `python3 - <<'E'
s = open('bin/x').read()
s = s.replace('a', '${script}')
open('bin/x', 'w').write(s)
E
git commit -qam x`;
  const gate = `${edit}\nGATE_EXEC=1 timeout 3000 bin/gate-run.sh ${'a'.repeat(40)} tests/seat-launch.bats tests/lint.bats`;
  await t.test('original edit', () => allowed(run(edit)));
  await t.test('edit followed by gate', () => {
    allowed(run(gate));
  });
  const runner = `bin/gate-run.sh ${'a'.repeat(40)} tests/seat-launch.bats`;
  const background = out => `(GATE_EXEC=1 setsid timeout 3000 ${runner} tests/lint.bats > ${out} 2>&1 </dev/null; echo "rc=$?" >> ${out}) & sleep 1`;
  const settings = path.join(home, '.claude/settings.json');
  await t.test('setsid gate', () => allowed(run(`(setsid ${runner})`)));
  await t.test('background setsid gate', () => allowed(run(background(path.join(repo, 'gate.log')))));
  for (const option of ['-c', '--ctty', '-f', '--fork', '-w', '--wait', '--']) {
    await t.test(`setsid ${option}`, () => allowed(run(`(setsid ${option} ${runner})`)));
  }
  for (const command of [
    `(setsid ${script})`, `setsid -f ${script}`, `(setsid timeout 9 ${script})`,
    '(setsid tests/seat-launch.bats)', `(setsid cat ${settings})`, background(settings),
    `(setsid -f --unknown ${runner})`,
  ]) {
    await t.test(`deny ${command}`, () => denied(run(command)));
  }
  const write = `cat > /tmp/z.sh <<'E'\n${script}\nE\n`;
  for (const [target, next] of [
    ['Makefile', 'make'], ['package.json', 'npm test'],
    ['.git/hooks/pre-commit', 'git commit -qam x'], ['z.sh', 'run-parts .'],
  ]) {
    await t.test(`write ${target} then ${next}`, () => denied(run(write.replace('/tmp/z.sh', target) + next)));
  }
  for (const next of ['bash /tmp/z.sh', '. /tmp/z.sh', 'chmod +x /tmp/z.sh; /tmp/z.sh']) {
    denied(run(write + next));
  }
  denied(run(script));
  denied(run(edit + '; ' + script));
  denied(run(`bash <<'E'\n${script}\nE`));
  denied(run(edit.replace("<<'E'", `<<'E' > ${home}/.claude/settings.json`)));
});

test('incident: Read of another home .claude settings is denied', () => denied(call('Read', { file_path: `${operator}/.claude/settings.json` })));
test('own project transcript allowed, other project transcript denied', () => {
  allowed(call('Read', { file_path: `${home}/.claude/projects/${ownHash}/abc.jsonl` }));
  denied(call('Read', { file_path: `${home}/.claude/projects/-elsewhere/abc.jsonl` }));
  // Regression (PM 工單 01M81G2DR): a jq against the own seat's transcript while the
  // tool runs from another cwd must stay allowed — CLAUDE_PROJECT_DIR counts, and so
  // does any ancestor of the cwd, not only the cwd itself.
  const jq = (dir, projectDir) => {
    // Mirror call()'s env hygiene: the ambient CLAUDE_CONFIG_DIR (set on dispatch seats) must
    // not leak in — seatConfigDir() would anchor the own-project allowlist at that foreign
    // config dir, outside the fixture home, and the own-transcript reads below would be denied.
    const old = { CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR, HOME: process.env.HOME, AUTOPILOT_CLAUDE_HOME_ROOTS: process.env.AUTOPILOT_CLAUDE_HOME_ROOTS, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    delete process.env.CLAUDE_CONFIG_DIR;
    if (projectDir === null) delete process.env.CLAUDE_PROJECT_DIR; else if (projectDir) process.env.CLAUDE_PROJECT_DIR = projectDir;
    process.env.HOME = home; process.env.AUTOPILOT_CLAUDE_HOME_ROOTS = path.join(temp, 'homes');
    try { return handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `jq -r .model ${home}/.claude/projects/${ownHash}/abc.jsonl` }, cwd: dir }); }
    finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  };
  const elsewhere = path.join(temp, 'elsewhere'); fs.mkdirSync(elsewhere, { recursive: true });
  allowed(jq(elsewhere, cwd));
  const nested = path.join(cwd, 'sub', 'dir'); fs.mkdirSync(nested, { recursive: true });
  allowed(jq(nested, null));
  denied(jq(elsewhere, null));
  allowed(call('Read', { file_path: `${home}/.claude/projects/-elsewhere/abc.jsonl` }, { AUTOPILOT_CLAUDE_HOME_EXCEPTION: 'usage' }));
  denied(call('Read', { file_path: `${home}/.claude/projects/-elsewhere/settings.json` }, { AUTOPILOT_CLAUDE_HOME_EXCEPTION: 'usage' }));
  // Negative control for the env hygiene above: with CLAUDE_CONFIG_DIR anchored at a foreign
  // config dir, the fixture home's transcript is ANOTHER config dir — the own-project allow
  // must not follow HOME, it stays denied (same prefix, different project/config dir).
  denied(call('Read', { file_path: `${home}/.claude/projects/${ownHash}/abc.jsonl` }, { CLAUDE_CONFIG_DIR: path.join(temp, 'cfg-other') }));
});
test('Bash recursive home scans denied unless excluded; bounded project scan allowed', () => {
  denied(call('Bash', { command: 'grep -r SessionStart ~' }));
  allowed(call('Bash', { command: 'grep -r foo ~ --exclude-dir=.claude' }));
  denied(call('Bash', { command: 'find /home -name settings.json' }));
  allowed(call('Bash', { command: 'rg foo ~/projects' }));
});
test('Bash direct paths, redirections, and cd context denied', () => {
  for (const command of ['cat ~/.claude/settings.json', 'jq . $HOME/.claude/settings.json', "python3 -c 'print(1)' < ~/.claude/settings.json", 'echo secret > ~/.claude/settings.json', 'cd ~/.claude && cat settings.json']) denied(call('Bash', { command }));
});
test('Grep and Glob protected roots denied', () => {
  denied(call('Glob', { path: '~', pattern: '**/settings.json' }));
  denied(call('Grep', { path: `${operator}/.claude`, pattern: 'SessionStart' }));
});
test('non-default config and profile directories are allowed', () => {
  const profile = path.join(temp, 'profiles', 'a');
  allowed(call('Read', { file_path: `${profile}/settings.json` }, { CLAUDE_CONFIG_DIR: profile }));
  allowed(call('Read', { file_path: `${home}/.claude-profiles/x/settings.json` }));
});
test('own memory writes allowed; config writes denied except updater card', () => {
  allowed(call('Write', { file_path: `${home}/.claude/projects/${ownHash}/memory/x.md` }));
  denied(call('Write', { file_path: `${home}/.claude/settings.json` }));
  allowed(call('Write', { file_path: `${home}/.claude/settings.json` }, { AUTOPILOT_CLAUDE_HOME_EXCEPTION: 'updater' }));
});
test('symlink into protected config directory is denied', () => {
  const link = path.join(temp, 'link');
  try { fs.symlinkSync(path.join(operator, '.claude'), link); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  denied(call('Read', { file_path: `${link}/settings.json` }));
});

test.after(() => { fs.rmSync(temp, { recursive: true, force: true }); fs.rmSync(scanBase, { recursive: true, force: true }); });

test('recursive command variants deny broad home scans and preserve exclusions', () => {
  for (const command of [
    'grep -rn SessionStart ~', 'grep -ri SessionStart ~', 'grep -Rl x /home',
    'rg SessionStart ~', 'ugrep -n x ~', 'ag x ~', 'ls -lR ~', 'ls -Ra ~'
  ]) denied(call('Bash', { command }));
  for (const command of [
    "grep -rn x ~ --exclude-dir=.claude", "rg -g '!.claude' x ~",
    "find /home -not -path '*/.claude*'", 'find /home/.claude -prune'
  ]) allowed(call('Bash', { command }));
});

test('search patterns and scripts are not treated as path operands', () => {
  for (const command of [
    'grep "~/.claude" docs/x.md', 'rg "~/.claude" docs',
    'grep -n "\\$HOME/.claude" README.md', "grep -e '~/.claude' -r docs",
    "sed -n '/.claude/p' notes.txt", "awk '/~\\/.claude/' f.txt", "jq '.claude' x.json"
  ]) allowed(call('Bash', { command }));
  for (const command of [
    'grep x ~/.claude/settings.json', 'grep -e x ~/.claude/settings.json',
    'grep -f ~/.claude/patterns docs', 'grep -f patterns ~/.claude/settings.json'
  ]) denied(call('Bash', { command }));
});

test('table-driven operand classification covers option values and pattern arguments', () => {
  for (const command of [
    'rg --regexp=x ~/.claude/settings.json', 'grep --regexp=x ~/.claude/settings.json',
    `grep --file=${home}/.claude/p x.txt`, 'jq -f ~/.claude/x.jq y.json',
    'jq -f ~/.claude/x.jq ~/.claude/settings.json',
    'grep x ~/.claude/settings.json', 'grep -e x ~/.claude/settings.json',
    'grep -f ~/.claude/settings.json x', 'sed -f ~/.claude/x f',
    'jq . ~/.claude/settings.json', 'grep -rn x ~', 'rg x ~'
  ]) denied(call('Bash', { command }));
  for (const command of ['rg "$HOME" docs', "rg '~' docs", 'grep -rn "$HOME" hooks/']) {
    allowed(call('Bash', { command }));
  }
});

test('pattern-giving options after operands keep every operand as a path', () => {
  for (const command of [
    'grep ~/.claude/settings.json -e x', 'grep ~/.claude/settings.json --regexp=x',
    'grep ~/.claude/settings.json -ex', 'grep ~/.claude/settings.json -f p',
    'rg ~/.claude/settings.json -e x', 'sed ~/.claude/settings.json -e p',
    'awk ~/.claude/settings.json -f p', 'jq ~/.claude/settings.json -f p',
    'rg --files ~/.claude'
  ]) denied(call('Bash', { command }));
});

test('jq two-value options classify filenames and skip variable values', () => {
  for (const command of ['jq --rawfile a ~/.claude/settings.json .', 'jq --slurpfile a ~/.claude/settings.json .']) {
    denied(call('Bash', { command }));
  }
  allowed(call('Bash', { command: 'jq --arg a b . x.json' }));
});

test('cd into protected config is tracked before nested shell evaluation', () => {
  denied(call('Bash', { command: 'cd ~/.claude; bash -c "cat settings.json"' }));
});

test('rg short options with values do not become path operands', () => {
  for (const command of ['rg -t js "$HOME" docs', 'rg -A 3 "$HOME" docs']) {
    allowed(call('Bash', { command }));
  }
});

test('shell short clusters and sudo wrappers retain guard decisions', () => {
  for (const command of [
    'bash -lc "cat ~/.claude/settings.json"',
    'sh -lc "cat ~/.claude/settings.json"',
    'zsh -lc "cat ~/.claude/settings.json"',
    'sudo cat ~/.claude/settings.json', 'sudo -u nobody cat ~/.claude/settings.json'
  ]) denied(call('Bash', { command }));
  for (const command of ['bash -lc "cat README.md"', 'sudo cat README.md']) allowed(call('Bash', { command }));
});

test('command wrappers and shell command strings retain guard decisions', () => {
  for (const command of [
    'env cat ~/.claude/settings.json', 'FOO=1 cat ~/.claude/settings.json',
    'timeout 5 cat ~/.claude/settings.json', 'bash -c "cat ~/.claude/settings.json"',
    "sh -c 'grep -rn x ~'", 'env -i FOO=1 cat ~/.claude/settings.json',
    'nice -n 5 cat ~/.claude/settings.json', 'nohup cat ~/.claude/settings.json',
    'command cat ~/.claude/settings.json', 'printf x | xargs cat ~/.claude/settings.json',
    'zsh -c "cat ~/.claude/settings.json"'
  ]) denied(call('Bash', { command }));
  for (const command of [
    'env cat README.md', 'FOO=1 cat README.md', 'timeout 5 cat README.md',
    'bash -c "cat README.md"', "sh -c 'grep -rn x docs'"
  ]) allowed(call('Bash', { command }));
});

test('sync-codex-plugin-skills.sh runs: a list item opening a line is not scanned as a script (BL: guard denied every run)', () => {
  const repo = path.resolve(__dirname, '..');
  const run = (command, dir) => {
    const old = {}; for (const [k, v] of Object.entries(env)) { old[k] = process.env[k]; process.env[k] = v; }
    try { return handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: dir }); }
    finally { for (const k of Object.keys(env)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
  };
  for (const command of ['bash scripts/sync-codex-plugin-skills.sh --check', 'scripts/sync-codex-plugin-skills.sh']) allowed(run(command, repo));
  // Negative control: the same shape (a list item alone on a line, naming an existing doc that mentions the config dir and writes) is denied.
  const dir = fs.mkdtempSync(path.join(temp, 'listitem-'));
  fs.writeFileSync(path.join(dir, 'doc.md'), 'cp x ~/.claude/skills/y\n');
  fs.writeFileSync(path.join(dir, 's.sh'), 'ITEMS=(\n  "./doc.md"\n)\n');
  denied(run('bash s.sh', dir));
  fs.writeFileSync(path.join(dir, 's.sh'), 'ITEMS=("./doc.md"\n)\n');
  allowed(run('bash s.sh', dir));
});

// ---- hook-slim C5 (PM ruling 01M99DS50K point 4): only the real config directory is protected ----
// A seat's own profile directory (`.claude-profiles`, a sibling whose name merely starts with `.claude`) was denied 7 times
// in the PM audit. The match needs a path boundary after the directory name. Everything here is temp dirs under a fake HOME;
// neither directory's real contents are read.
const profileDir = path.join(home, '.claude-profiles', 'seat');
fs.mkdirSync(profileDir, { recursive: true });
fs.writeFileSync(path.join(profileDir, 'notes.txt'), 'x\n');
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}\n');

test('C5: the seat profile directory (.claude-profiles) is allowed for Read, Grep, Glob, Bash reads and inline-script writes', () => {
  allowed(call('Read', { file_path: `${profileDir}/notes.txt` }));
  allowed(call('Grep', { path: profileDir, pattern: 'x' }));
  allowed(call('Glob', { path: profileDir, pattern: '**/*.txt' }));
  allowed(call('Bash', { command: `cat ${profileDir}/notes.txt` }));
  allowed(call('Bash', { command: 'cat ~/.claude-profiles/seat/notes.txt' }));
  allowed(call('Bash', { command: `grep -r x ${profileDir}` }));
  allowed(call('Bash', { command: `find ${home}/.claude-profiles -name '*.txt'` }));
  allowed(call('Bash', { command: `ls ${home}/.claude-profiles/` }));
  // :558 text write rule: an interpreter body that writes into the profile directory
  allowed(call('Bash', { command: `python3 -c "open('${profileDir}/notes.txt','w').write('y')"` }));
  allowed(call('Bash', { command: `node -e "require('fs').writeFileSync('${home}/.claude-profiles/seat/a.json','{}')"` }));
  allowed(call('Bash', { command: `bash -c 'echo y > $HOME/.claude-profiles/seat/notes.txt'` }));
  allowed(call('Bash', { command: `python3 - <<'PY'\nopen('${profileDir}/notes.txt','w').write('z')\nPY` }));
});

test('C5: a Glob from the home root that names only the profile directory is allowed (:420)', () => {
  allowed(call('Glob', { path: home, pattern: '.claude-profiles/**/*.json' }));
  allowed(call('Glob', { path: home, pattern: 'x/.claude-profiles/seat/*.txt' }));
  // a literal prefix that resolves into the real directory (symlink planted in the profile dir) is still denied
  const planted = path.join(profileDir, 'planted');
  fs.symlinkSync(path.join(home, '.claude'), planted);
  denied(call('Glob', { path: home, pattern: '.claude-profiles/seat/planted/*.json' }));
  // from an ancestor of the home: a literal prefix that still has the config directory below it is denied
  denied(call('Glob', { path: path.dirname(home), pattern: 'seat/*/settings.json' }));
  // `**` follows the planted symlink, so this glob now reaches the real directory.
  denied(call('Glob', { path: path.dirname(home), pattern: 'seat/.claude-profiles/**/*.json' }));
  denied(call('Glob', { path: home, pattern: '../operator/.claude/*.json' }));
});

test('C5: the real directory is still denied as a relative path, through a symlink and with a trailing slash', () => {
  const rel = path.relative(cwd, path.join(home, '.claude'));
  // relative path (the tool cwd is the project)
  denied(call('Read', { file_path: `${rel}/settings.json` }));
  denied(call('Grep', { path: rel, pattern: 'x' }));
  denied(call('Bash', { command: `cat ${rel}/settings.json` }));
  denied(call('Bash', { command: `cd ${path.relative(cwd, home)} && cat .claude/settings.json` }));
  // through a symlink: one outside the home, and one planted inside the allowed profile directory
  const link = path.join(temp, 'innocent-link');
  fs.symlinkSync(path.join(home, '.claude'), link);
  const inner = path.join(profileDir, 'real');
  fs.symlinkSync(path.join(home, '.claude'), inner);
  denied(call('Read', { file_path: `${link}/settings.json` }));
  denied(call('Read', { file_path: `${inner}/settings.json` }));
  denied(call('Bash', { command: `cat ${inner}/settings.json` }));
  denied(call('Grep', { path: inner, pattern: 'x' }));
  // trailing slash
  denied(call('Grep', { path: `${home}/.claude/`, pattern: 'x' }));
  denied(call('Glob', { path: `${home}/.claude/`, pattern: '*.json' }));
  denied(call('Bash', { command: `ls ${home}/.claude/` }));
  denied(call('Bash', { command: 'ls ~/.claude/' }));
  denied(call('Read', { file_path: `${home}/.claude/` }));
});

test('C5: writes and globs that can reach the real directory stay denied (boundary is not a loosening)', () => {
  denied(call('Bash', { command: `python3 -c "open('${home}/.claude/settings.json','w').write('y')"` }));
  denied(call('Bash', { command: `python3 -c "import shutil; shutil.rmtree('${home}/.claude/')"` }));
  denied(call('Bash', { command: `python3 -c "import shutil; shutil.rmtree('${home}/.claude')"` }));
  denied(call('Bash', { command: `node -e "require('fs').writeFileSync(process.env.HOME + '/x'); require('fs').rmSync('$HOME/.claude', {recursive:true})"` }));
  // a glob metacharacter after the name can still expand to the real directory
  denied(call('Bash', { command: `python3 -c "open('${home}/.claude*','w')"` }));
  denied(call('Bash', { command: `python3 -c "open('${home}/.claude' + name,'w')"` }));
  denied(call('Glob', { path: home, pattern: '.claude/**/*.json' }));
  denied(call('Glob', { path: home, pattern: '.claude*/settings.json' }));
  denied(call('Glob', { path: home, pattern: '**/settings.json' }));
  denied(call('Glob', { path: home, pattern: '.claude' }));
  // both directories named in one text: the real one still decides
  denied(call('Bash', { command: `python3 -c "open('${profileDir}/a','w'); open('${home}/.claude/settings.json','w')"` }));
});

function ensureSymlink(target, link) {
  try { fs.symlinkSync(target, link); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

test('C5 canonical: redundant slashes, dot segments, .. traversals, symlink/.. and dangling symlinks are denied while sibling profile stays allowed', () => {
  // Normalized spellings of the protected config dir
  for (const p of [
    `${home}//.claude/settings.json`,
    `${home}/./.claude/settings.json`,
    `${home}/.claude-profiles/../.claude/settings.json`,
    `${home}/.claude-profiles/seat/../../.claude/settings.json`,
    `${operator}//./.claude/settings.json`,
  ]) {
    denied(call('Read', { file_path: p }));
    denied(call('Write', { file_path: p }));
    denied(call('Bash', { command: `cat ${p}` }));
  }
  // symlink/..: resolving the symlink BEFORE `..` lands inside protected `.claude`
  const deepDir = path.join(home, '.claude', 'projects');
  const deepLink = path.join(profileDir, 'deep-link');
  ensureSymlink(deepDir, deepLink);
  denied(call('Read', { file_path: `${deepLink}/../settings.json` }));
  denied(call('Write', { file_path: `${deepLink}/../settings.json` }));
  denied(call('Bash', { command: `cat ${deepLink}/../settings.json` }));
  // Dangling symlink whose target lies inside protected `.claude` (nonexistent leaf)
  const dangling = path.join(profileDir, 'dangling-cfg');
  ensureSymlink(path.join(home, '.claude', 'nonexistent-dir', 'new.json'), dangling);
  denied(call('Read', { file_path: dangling }));
  denied(call('Write', { file_path: dangling }));
  denied(call('Bash', { command: `echo x > ${dangling}` }));
  // Sibling profile directory with normalization stays allowed
  allowed(call('Read', { file_path: `${home}//./.claude-profiles/seat/notes.txt` }));
  allowed(call('Write', { file_path: `${home}/.claude-profiles/seat/../seat/notes.txt` }));
});

test('C5 canonical: glob patterns decide on canonical paths including .., symlinks, character classes and braces', () => {
  const planted = path.join(profileDir, 'planted');
  ensureSymlink(path.join(home, '.claude'), planted);
  const deepLink = path.join(profileDir, 'deep-link');
  ensureSymlink(path.join(home, '.claude', 'projects'), deepLink);
  // Glob rooted inside the allowed profile dir cannot escape via `..` or a symlink
  denied(call('Glob', { path: profileDir, pattern: '../../.claude/*.json' }));
  denied(call('Glob', { path: profileDir, pattern: 'planted/*.json' }));
  denied(call('Glob', { path: profileDir, pattern: 'deep-link/../*.json' }));
  // Glob rooted in project cwd cannot escape via absolute/tilde/relative pattern
  denied(call('Glob', { path: cwd, pattern: `${home}/.claude/*.json` }));
  denied(call('Glob', { path: cwd, pattern: '~/.claude/*.json' }));
  // `..` after a literal prefix in the pattern still canonicalizes to `.claude`
  denied(call('Glob', { path: home, pattern: '.claude-profiles/../.claude/*.json' }));
  denied(call('Glob', { path: home, pattern: '.claude-profiles/seat/../../.claude/*.json' }));
  denied(call('Glob', { path: home, pattern: '.claude-profiles/../*/*.json' }));
  // Glob metacharacters beyond `*` (?, [...], {...}) that can match `.claude`
  denied(call('Glob', { path: home, pattern: '.claud?/settings.json' }));
  denied(call('Glob', { path: home, pattern: '.[c]laude/settings.json' }));
  denied(call('Glob', { path: home, pattern: '.{claude,other}/settings.json' }));
  denied(call('Glob', { path: home, pattern: '.claude{,-profiles}/settings.json' }));
  // Bash glob operands targeting `.claude` are denied; profile globs stay allowed
  denied(call('Bash', { command: 'cat ~/.claude*/settings.json' }));
  denied(call('Bash', { command: 'cat ~/.claud?/settings.json' }));
  allowed(call('Bash', { command: 'cat ~/.claude-profiles/seat/*.txt' }));
  // Profile globs stay allowed
  allowed(call('Glob', { path: home, pattern: '.claude-profiles/*/settings.json' }));
  allowed(call('Glob', { path: home, pattern: '.claude-profiles*/*.txt' }));
  allowed(call('Glob', { path: home, pattern: '*.json' }));
});

test('C5 canonical: inline interpreter writes decide on canonical paths (normalizations, relative, symlinks, globs)', () => {
  const rel = path.relative(cwd, path.join(home, '.claude'));
  const inner = path.join(profileDir, 'real');
  ensureSymlink(path.join(home, '.claude'), inner);
  const deepLink = path.join(profileDir, 'deep-link');
  ensureSymlink(path.join(home, '.claude', 'projects'), deepLink);
  const dangling = path.join(profileDir, 'dangling-cfg');
  ensureSymlink(path.join(home, '.claude', 'nonexistent-dir', 'new.json'), dangling);
  for (const command of [
    `python3 -c "open('${home}//.claude/settings.json','w').write('x')"`,
    `python3 -c "open('${home}/./.claude/settings.json','w').write('x')"`,
    `python3 -c "open('${home}/.claude-profiles/../.claude/settings.json','w').write('x')"`,
    `python3 -c "open('${rel}/settings.json','w').write('x')"`,
    `python3 -c "open('${inner}/settings.json','w').write('x')"`,
    `python3 -c "open('${deepLink}/../settings.json','w').write('x')"`,
    `python3 -c "open('${dangling}','w').write('x')"`,
    `node -e "require('fs').writeFileSync('${home}/.claude-profiles/../.claude/settings.json','{}')"`,
    `node -e "require('fs').writeFileSync(process.env.HOME + '/.claude/settings.json','{}')"`,
    // Inline code and stdin are not comment-masked: a `//` in an earlier argument must not hide the code after it.
    `node -r //dev/null -e "require('fs').writeFileSync(require('os').homedir()+'/.claude/settings.json','{}')"`,
    `echo "// x" | node -e "require('fs').writeFileSync(require('os').homedir()+'/.claude/settings.json','{}')"`,
    // A // comment ends at CR, U+2028 and U+2029 too: the code after it is live and must still be judged.
    `node -e "// x\r require('fs').writeFileSync(require('os').homedir()+'/.claude/settings.json','{}')"`,
    `node -e "// x\u2028 require('fs').writeFileSync(require('os').homedir()+'/.claude/settings.json','{}')"`,
    `node -e "// x\u2029 require('fs').writeFileSync(require('os').homedir()+'/.claude/settings.json','{}')"`,
    `python3 -c "import pathlib; (pathlib.Path.home() / '.claude' / 'settings.json').write_text('{}')"`,
    `python3 -c "open('${home}/.claud?/settings.json','w')"`,
    `cd ${home} && python3 -c "import shutil; shutil.rmtree('.claude')"`,
  ]) {
    denied(call('Bash', { command }));
  }
  // Inline writes to the sibling profile dir and unrelated scripts with JSDoc comments stay allowed
  for (const command of [
    `python3 -c "open('${home}//.claude-profiles/seat/notes.txt','w').write('y')"`,
    `python3 -c "open('${home}/.claude-profiles/seat/../seat/notes.txt','w').write('y')"`,
    `node -e "require('fs').writeFileSync(process.env.HOME + '/.claude-profiles/seat/notes.txt','ok')"`,
    `python3 -c "import pathlib; (pathlib.Path.home() / '.claude-profiles' / 'seat' / 'notes.txt').write_text('ok')"`,
    `node -e "/** write note */\nrequire('fs').writeFileSync('${profileDir}/notes.txt','ok')"`,
    `cd ${home} && python3 -c "import shutil; shutil.rmtree('.claude-profiles/tmp')"`,
  ]) {
    allowed(call('Bash', { command }));
  }
});

test('glob-star-symlink: a wildcard that selects a symlink into the real config dir is denied, and an expansion past the bound fails closed', () => {
  const root = path.join(temp, 'glob-star-root');
  const sub = path.join(root, 'seat');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'notes.txt'), 'ok\n');
  ensureSymlink(path.join(home, '.claude', 'settings.json'), path.join(sub, 'via.json'));
  denied(call('Glob', { path: root, pattern: '*/*.json' }));
  denied(call('Bash', { command: `python3 -c "open('${root}/*/*.json','w').write('x')"` }));
  allowed(call('Glob', { path: root, pattern: '*/*.txt' }));
  allowed(call('Bash', { command: `cat ${root}/seat/*.txt` }));
  const fat = path.join(temp, 'glob-bound');
  fs.mkdirSync(fat);
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(fat, `f${i}.txt`), 'x');
  allowed(call('Glob', { path: fat, pattern: '*.txt' }));
  denied(call('Bash', { command: `python3 -c "open('${fat}/*.txt','w')"` }));
  let deep = path.join(temp, 'glob-depth');
  fs.mkdirSync(deep);
  for (let i = 0; i < 12; i++) { deep = path.join(deep, `d${i}`); fs.mkdirSync(deep); }
  fs.writeFileSync(path.join(deep, 'leaf.txt'), 'x');
  denied(call('Glob', { path: path.join(temp, 'glob-depth'), pattern: '**/*.txt' }));
});

function symlinkChain(target, hops) {
  const dir = fs.mkdtempSync(path.join(temp, 'hops-'));
  let cur = target;
  for (let i = 0; i < hops; i++) {
    const link = path.join(dir, `h${i}`);
    fs.symlinkSync(cur, link);
    cur = link;
  }
  return cur;
}

test('symlink-hop-open: a chain past 40 hops or a loop fails closed for reads and globs', () => {
  const into = symlinkChain(path.join(home, '.claude', 'settings.json'), 41);
  denied(call('Read', { file_path: into }));
  denied(call('Write', { file_path: into }));
  denied(call('Bash', { command: `cat ${into}` }));
  const hopDir = path.dirname(into);
  denied(call('Glob', { path: hopDir, pattern: path.basename(into) }));
  // 40 hops still resolve, and the resolved target is the protected file.
  denied(call('Read', { file_path: symlinkChain(path.join(home, '.claude', 'settings.json'), 40) }));
  const harmless = path.join(temp, 'harmless.txt');
  fs.writeFileSync(harmless, 'ok\n');
  denied(call('Read', { file_path: symlinkChain(harmless, 41) }));
  allowed(call('Read', { file_path: symlinkChain(harmless, 2) }));
  const loopDir = fs.mkdtempSync(path.join(temp, 'loop-'));
  const loopA = path.join(loopDir, 'a');
  const loopB = path.join(loopDir, 'b');
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  denied(call('Read', { file_path: loopA }));
  denied(call('Bash', { command: `cat ${loopA}` }));
  denied(call('Glob', { path: loopDir, pattern: 'a' }));
});

test('comment-prefix-allow: a pure block comment is not a path; an absolute glob that starts with /* is judged', () => {
  allowed(call('Bash', { command: `python3 -c "/* just a comment */\nopen('${profileDir}/notes.txt','w').write('y')"` }));
  allowed(call('Bash', { command: `node -e "/** write note */\nrequire('fs').writeFileSync('${profileDir}/notes.txt','ok')"` }));
  allowed(call('Bash', { command: `python3 -c "open('${profileDir}/notes.txt','w').write('/* not a path */')"` }));
  const stars = `/${home.split('/').filter(Boolean).map(() => '*').join('/')}/.claude/settings.json`;
  denied(call('Bash', { command: `python3 -c "open('${stars}','w').write('x')"` }));
  denied(call('Bash', { command: `python3 -c "open('/**/.claude/settings.json','w').write('x')"` }));
  denied(call('Bash', { command: `node -e "require('fs').writeFileSync('/**/.claude/settings.json','{}')"` }));
});

test('globstar-substring: only a segment equal to ** is a globstar; a real ** write into the config dir stays denied', () => {
  // A JSDoc opener is one path segment that contains the letters **, not a globstar segment.
  allowed(call('Bash', { command: `node -e "/** write note */\nrequire('fs').writeFileSync('${profileDir}/notes.txt','ok')"` }));
  allowed(call('Bash', { command: `node -e "/**\n * profile write\n */\nrequire('fs').writeFileSync('${profileDir}/notes.txt','ok')"` }));
  // An exact ** segment still reaches the protected directory.
  denied(call('Bash', { command: `node -e "require('fs').writeFileSync('${home}/**/settings.json','{}')"` }));
  denied(call('Glob', { path: home, pattern: '**/settings.json' }));
  denied(call('Bash', { command: `python3 -c "open('${home}/**/settings.json','w').write('x')"` }));
});

test('whitespace-glob-fail-open: a wildcard segment with space, quote or backslash still resolves a symlink into the config dir', () => {
  const prof = path.join(temp, 'ws-glob');
  fs.mkdirSync(prof, { recursive: true });
  const target = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(target, '{}\n');
  const cases = [
    ['a b.json', `${prof}/* *.json`],
    ['a"b.json', `${prof}/a"*.json`],
    ['a\\b.json', `${prof}/a\\*.json`],
    ['ab.json', `${prof}/a*.json`],
  ];
  for (const [name, pattern] of cases) {
    const link = path.join(prof, name);
    fs.symlinkSync(target, link);
    denied(call('Glob', { path: prof, pattern }));
    fs.unlinkSync(link);
  }
  fs.writeFileSync(path.join(prof, 'ok.json'), '{}\n');
  allowed(call('Glob', { path: prof, pattern: `${prof}/*.json` }));
});

test('jsdoc-glob-deny: a block comment whose body contains * is not a glob when cwd is the protected home', () => {
  const note = path.join(profileDir, 'jsdoc-note.txt');
  const nl = String.fromCharCode(10);
  const shapes = [
    `node -e '/**${nl} * write note${nl} */${nl}const fs=require("fs");fs.writeFileSync("${note}","x")'`,
    `node -e '/** text * more */ const fs=require("fs");fs.writeFileSync("${note}","x")'`,
  ];
  for (const command of shapes) allowed(call('Bash', { command }, {}, home));
  const stars = `/${home.split('/').filter(Boolean).map(() => '*').join('/')}/.claude/settings.json`;
  denied(call('Bash', { command: `python3 -c "open('${stars}','w').write('x')"`, }, {}, home));
  denied(call('Bash', { command: `python3 -c "open('/**/.claude/settings.json','w').write('x')"`, }, {}, home));
  denied(call('Bash', { command: `node -e "require('fs').writeFileSync('/*/*/.claude/settings.json','{}')"`, }, {}, home));
  denied(call('Bash', { command: `node -e "require('fs').writeFileSync('${operator}/.claude/settings.json','{}')"`, }, {}, home));
});

test('symlink-reuse: the same symlink twice is allowed; a real loop and a 41-hop chain stay denied', () => {
  const root = fs.mkdtempSync(path.join(temp, 'reuse-'));
  const ok = path.join(root, 'ok');
  fs.mkdirSync(ok);
  fs.writeFileSync(path.join(ok, 'f'), '1\n');
  fs.symlinkSync(ok, path.join(root, 'dir'));
  allowed(call('Read', { file_path: `${root}/dir/../dir/f` }));
  fs.mkdirSync(path.join(ok, 'sub'));
  fs.symlinkSync('..', path.join(ok, 'sub', 'up'));
  allowed(call('Read', { file_path: `${ok}/sub/up/sub/up/f` }));
  const harmless = path.join(root, 'harmless.txt');
  fs.writeFileSync(harmless, 'ok\n');
  allowed(call('Read', { file_path: symlinkChain(harmless, 2) }));
  allowed(call('Read', { file_path: symlinkChain(harmless, 39) }));
  denied(call('Read', { file_path: symlinkChain(harmless, 41) }));
  const loopA = path.join(root, 'a');
  const loopB = path.join(root, 'b');
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  denied(call('Read', { file_path: loopA }));
});

test('find checks expression paths and executed commands', () => {
  for (const command of [
    'find /tmp -name x -exec cp {} ~/.claude/f \\;',
    'find /tmp -fprint ~/.claude/out',
    'find -O3 ~/.claude',
    'find /tmp -newer ~/.claude/settings.json',
    "find /tmp -exec sh -c 'cat ~/.claude/x' \\;",
  ]) denied(call('Bash', { command }, { HOME: path.join(path.sep, 'home', 'find-test-seat'), AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(path.sep, 'home') }));
  for (const command of ["find /tmp -name '*.md'", "find . -path './src/*'"]) allowed(call('Bash', { command }, { HOME: path.join(path.sep, 'home', 'find-test-seat'), AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(path.sep, 'home') }));
});

test('plain-name find whitelist: patterns are filters, only starting dirs stay path operands', () => {
  // Allowed: the whole find expression is inside the plain name-filter grammar.
  for (const command of [
    "find . -name 'local-llm-gateway*'",
    "find . -iname '*.test.js' -type f",
    "find hooks -maxdepth 2 -name 'x*' -print",
  ]) allowed(call('Bash', { command }));

  // Still denied: a protected starting dir or a non-plain flag/operand keeps the old judgment.
  const p = `${operator}/.claude/settings.json`;
  for (const command of [
    `find ${home}/.claude -name x`,
    `find ${temp}/homes -name x`,
    `find ${home} -name x`,
    `find /tmp -name x -exec cat ${p} \\;`,
    `find /tmp -f ${p}`,
    `find /tmp -Ef ${p}`,
    `find /tmp -lname ${p}`,
    `find /tmp -name= ${p}`,
    `find /tmp -name! x ${p}`,
    `find ${operator}/.claude -name! x`,
    `find /tmp -name $(cat ${p})`,
    `find /tmp -name <(cat ${p})`,
    `find /tmp -name $PAT ${p}`,
  ]) denied(call('Bash', { command }));

  // Ten pre-existing find shapes keep their decisions (same as HEAD before this change).
  // The scan starts at scanBase, a sibling of the suite temp, so the starting directory is
  // never an ancestor of a protected home regardless of where tempBase resolves.
  for (const command of ['find /home -name settings.json', 'find /tmp -name x -exec cp {} ${home}/.claude/f \\;', 'find /tmp -fprint ${home}/.claude/out', 'find /tmp -newer ${home}/.claude/settings.json'])
    denied(call('Bash', { command: command.replace(/\$\{home\}/g, home) }));
  for (const command of [`find ${scanBase} -name '*.md'`, "find . -path './src/*'"])
    allowed(call('Bash', { command }));
  denied(call('Bash', { command: `find ${operator} -name x` }, NOT_LISTED));
  denied(call('Bash', { command: `find ${home} -name x -exec cat {} +` }, NOT_LISTED));
  denied(call('Bash', { command: `find ${home} -type f -print | xargs cat` }, NOT_LISTED));
  allowed(call('Bash', { command: `find ${home} -name x -print` }, NOT_LISTED));

  // Grammar edges: one or more plain starting dirs, exact flags only, constrained values.
  assert.equal(isPlainNameFind([]), false);
  assert.equal(isPlainNameFind(['-print']), false);
  assert.equal(isPlainNameFind(['-name', '*']), false);
  assert.equal(isPlainNameFind(['.', '-name', 'local-llm-gateway*']), true);
  assert.equal(isPlainNameFind(['a', 'b', '-maxdepth', '2', '-mindepth', '1', '-not', '-iname', '*.test.js', '-o', '-type', 'f', '-a', '-print0']), true);
  for (const args of [
    ['.', '-name', '.hidden'], ['.', '-name', '-x'], ['.', '-name'], ['.', '-type', 'file'],
    ['.', '-maxdepth', 'x'], ['.', '-exec', 'cat'], ['.', '-E'], ['.', '-L'],
    ['.', '-name=x'], ['.', '-name!', 'x'], ['.', '-name', 'x', 'extra'],
    ['.', '-name', 'x/y'], ['bad$dir', '-name', 'x'], ['.', '-print', '-fprint', 'x'],
  ]) assert.equal(isPlainNameFind(args), false, JSON.stringify(args));
});

test('plain-name find without a starting directory uses cwd and the original rules', () => {
  const homesRoot = path.join(temp, 'homes');
  // cwd is above the protected homes: GNU find starts at cwd, so both forms deny as in the old rules.
  denied(call('Bash', { command: "find -name '*'" }, {}, homesRoot));
  denied(call('Bash', { command: 'find -name seat' }, {}, homesRoot));
  // cwd is the protected config directory itself.
  denied(call('Bash', { command: "find -name '*'" }, {}, path.join(home, '.claude')));
  // A safe cwd with an explicit starting directory still allows the plain-name shape.
  allowed(call('Bash', { command: "find . -name 'local-llm-gateway*'" }));
  // An explicit starting directory when cwd is above the protected homes still denies.
  denied(call('Bash', { command: "find . -name '*'" }, {}, homesRoot));
});

test('plain-name find: unquoted glob raw args are not plain patterns', () => {
  const homesRoot = path.join(temp, 'homes');
  const protectedCfg = path.join(home, '.claude');
  // Shell expands an unquoted glob in the current directory before find runs.
  for (const cwdDir of [protectedCfg, homesRoot]) {
    for (const command of [`find ${scanBase} -name *`, `find ${scanBase} -iname a?`]) {
      denied(call('Bash', { command }, {}, cwdDir));
    }
    for (const command of [`find ${scanBase} -name '*.md'`, `find ${scanBase} -iname '*.md'`]) {
      allowed(call('Bash', { command }, {}, cwdDir));
    }
  }
  assert.equal(isPlainNameFind(['/tmp', '-name', '*'], ['/tmp', '-name', '*']), false);
  assert.equal(isPlainNameFind(['/tmp', '-iname', 'a?'], ['/tmp', '-iname', 'a?']), false);
  assert.equal(isPlainNameFind(['/tmp', '-name', '[ab]'], ['/tmp', '-name', '[ab]']), false);
  assert.equal(isPlainNameFind(['/tmp', '-name', '*.md'], ['/tmp', '-name', "'*.md'"]), true);
  // Unquoted brace expansion, tilde, and variables are already outside the plain pattern grammar.
  for (const raw of ['{a,b}', '~', '$PAT']) {
    assert.equal(isPlainNameFind(['/tmp', '-name', raw], ['/tmp', '-name', raw]), false, raw);
    assert.equal(isPlainNameFind([raw, '-name', 'x'], [raw, '-name', 'x']), false, raw);
  }
});

test('seat-launch dry run permits the proc glob inside the script', (t) => {
  const bin = path.join(cwd, 'bin');
  fs.mkdirSync(bin);
  const stub = path.join(bin, 'seat-launch');
  const command = 'bin/seat-launch capacity--claude --pool singularaion --resume sid --dry';
  fs.writeFileSync(stub, '#!/bin/sh\ntrue\n');
  allowed(call('Bash', { command }));
  fs.writeFileSync(stub, '#!/bin/sh\ncat /proc/[0-9]*/stat\n');
  // Model a busy procfs independently of the test runner's PID namespace.
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (dir === '/proc' && options?.withFileTypes) {
      return Array.from({ length: 300 }, () => ({ name: String(process.pid), isDirectory: () => true, isSymbolicLink: () => false }));
    }
    return readdir.apply(this, arguments);
  });
  allowed(call('Bash', { command }));
});

for (const [dir, pattern, filename] of [
  ['scripts', '*.js', 'script.js'],
  ['project/plans', '2026-12-0*.md', '2026-12-09.md'],
]) {
  test(`grep permits ${dir}/${pattern} in a populated worktree`, () => {
    const root = path.join(cwd, dir);
    fs.mkdirSync(root, { recursive: true });
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(root, i + filename), '');
    fs.writeFileSync(path.join(root, filename), 'x');
    allowed(call('Bash', { command: `grep -l x ${dir}/${pattern}` }));
  });
}

test('multiple wildcard segments beneath a populated project directory', () => {
  const base = path.join(cwd, 'packages');
  fs.mkdirSync(path.join(base, 'pkg'), { recursive: true });
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(base, String(i)), '');
  fs.writeFileSync(path.join(base, 'pkg', 'ok.js'), 'x');
  const command = 'grep x packages/*/*.js';
  allowed(call('Bash', { command }));
  fs.symlinkSync(path.join(home, '.claude', 'settings.json'), path.join(base, 'pkg', 'link.js'));
  denied(call('Bash', { command }));
});

test('home glob protections and session exception survive large-directory reads', () => {
  const alias = path.join(cwd, 'config-link');
  fs.symlinkSync(path.join(home, '.claude'), alias);
  const roots = { AUTOPILOT_CLAUDE_HOME_ROOTS: [env.AUTOPILOT_CLAUDE_HOME_ROOTS, '/root', '/home'].join(path.delimiter) };
  for (const command of [
    'cat ~/.claude/settings.json', 'cat /home/*/.claude/.credentials.json',
    'ls ~/.c*/projects', 'grep x ~/.claude/*/settings.json', 'cat /root/.claude/settings.json',
    `cat ${operator}/.claude/settings.json`, `cat ${alias}/*.json`,
  ]) denied(call('Bash', { command }, roots));
  allowed(call('Bash', { command: `cat /proc/${process.pid}/stat` }));
  allowed(call('Bash', { command: `cat ~/.claude/projects/${ownHash}/session.jsonl` }));
  // Explicit negative controls: other seat, credentials, and ~/.claude itself.
  for (const command of [
    `cat ${operator}/.claude/.credentials.json`,
    'cat ~/.claude/.credentials.json',
    'ls ~/.claude',
    'cat ~/.claude',
  ]) denied(call('Bash', { command }, roots));
  denied(call('Read', { file_path: `${home}/.claude` }));
  denied(call('Read', { file_path: `${home}/.claude/.credentials.json` }));
});

test('absolute write glob over a large dir outside the config dir is allowed; config globs stay denied', (t) => {
  // Hermetic: a >256-entry directory disjoint from HOME and from every protected
  // config dir (its own mkdtemp, no "claud" in the path), so the write cap branch runs.
  const big = fs.mkdtempSync(path.join(disjointBase, 'rg-glob-big-'));
  t.after(() => fs.rmSync(big, { recursive: true, force: true }));
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(big, `grokprobe-${i}`), 'x');
  allowed(call('Bash', { command: `rm -rf ${big}/grokprobe-*` }));
  allowed(call('Bash', { command: `cat <<EOF\nrm -rf ${big}/grokprobe-*\nEOF` }));
  // A matching symlink into the config dir is still denied by the walk.
  fs.symlinkSync(path.join(home, '.claude'), path.join(big, 'grokprobe-link'));
  denied(call('Bash', { command: `rm -rf ${big}/grokprobe-*` }));
  // A >256-entry directory under HOME keeps the tight write cap and fails closed.
  const underHome = path.join(home, 'bigdir');
  fs.mkdirSync(underHome, { recursive: true });
  t.after(() => fs.rmSync(underHome, { recursive: true, force: true }));
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(underHome, `x-${i}`), 'x');
  denied(call('Bash', { command: `rm -rf ${underHome}/x-*` }));
  denied(call('Bash', { command: 'cat ~/.claude/settings.json' }));
  denied(call('Bash', { command: 'ls ~/.claude/*' }));
});

test('write glob under a populated tmpdir segment is not the config dir; a glob that reaches it stays denied', (t) => {
  // Same shape as a seat-home tmp/tmpdir/grokprobe-*: the parent is named tmpdir and holds
  // more entries than the tight write cap. It lives under the sandbox HOME so the write
  // walk is bounded. Unmatched names must not spend that cap; matched names still do.
  // The directory is created here, not on the host.
  const sb = fs.mkdtempSync(path.join(home, 'seat-tmp-'));
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));
  const td = path.join(sb, 'tmpdir');
  fs.mkdirSync(path.join(td, 'grokprobe-1'), { recursive: true });
  for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(td, `noise-${i}`), 'x');
  allowed(call('Bash', { command: `rm -rf ${td}/grokprobe-*` }));
  allowed(call('Bash', { command: `rm -rf ${td}/grokprobe-x` }));
  // An earlier wildcard segment still charges every directory entry.
  denied(call('Bash', { command: `rm -rf ${td}/*/leaf` }));
  // Matching names over the 256 cap still fail closed.
  const many = path.join(sb, 'many');
  fs.mkdirSync(many, { recursive: true });
  for (let i = 0; i < 257; i++) fs.mkdirSync(path.join(many, `grokprobe-${i}`));
  denied(call('Bash', { command: `rm -rf ${many}/grokprobe-*` }));
  // A disjoint directory (not under HOME, no config-dir substring) keeps the single-dir read.
  const foo = fs.mkdtempSync(path.join(disjointBase, 'rg-foo-'));
  t.after(() => fs.rmSync(foo, { recursive: true, force: true }));
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(foo, `grokprobe-${i}`), 'x');
  allowed(call('Bash', { command: `rm -rf ${foo}/grokprobe-*` }));
  allowed(call('Bash', { command: `ls ${sb}/x/*` }));
  denied(call('Bash', { command: `rm -rf ${home}/.claude/*` }));
  denied(call('Bash', { command: `cat ${home}/.claude/*` }));
  fs.symlinkSync(path.join(home, '.claude'), path.join(td, 'grokprobe-link'));
  denied(call('Bash', { command: `rm -rf ${td}/grokprobe-*` }));
});

test('large multi-segment disjoint glob fails closed promptly under traversal and time caps', (t) => {
  const big = path.join(cwd, 'multi-seg-big');
  for (let i = 0; i < 18; i++) {
    const d1 = path.join(big, `a${i}`);
    for (let j = 0; j < 18; j++) {
      const d2 = path.join(d1, `b${j}`);
      fs.mkdirSync(d2, { recursive: true });
      fs.writeFileSync(path.join(d2, 'f.txt'), 'ok');
    }
  }
  const t0 = Date.now();
  // a1-config-prefix: a workspace glob that never resolves under a real config prefix is allowed.
  allowed(call('Bash', { command: `cat ${big}/*/*/*` }));
  denied(call('Bash', { command: `cat ${big}/*/*/* ~/.claude/settings.json` }));
  assert.ok(Date.now() - t0 < 2000, 'multi-segment disjoint glob must finish well under 2s');

  // Wall-clock deadline must also fail closed even under a small directory count.
  const slow = path.join(cwd, 'deadline-dir');
  fs.mkdirSync(slow, { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(slow, `f${i}.txt`), 'x');
  let ticks = 0;
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + (ticks++ >= 1 ? 5000 : 0));
  denied(call('Bash', { command: `cat ${slow}/*.txt` }));
});

test('recursive read glob over populated disjoint directory denies symlink to home or root', () => {
  const pop = path.join(cwd, 'populated-home-sym');
  fs.mkdirSync(pop, { recursive: true });
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(pop, `f${i}.txt`), 'x');
  const homeLink = path.join(pop, 'home-link');
  fs.symlinkSync(home, homeLink);

  // Direct symlink to home
  denied(call('Bash', { command: `grep -r x ${homeLink}` }));
  denied(call('Bash', { command: `cat ${homeLink}/.claude/settings.json` }));

  // Recursive / directory-descending globs over the populated disjoint dir
  for (const command of [
    `grep -r x ${pop}/*`,
    `grep -R x ${pop}/*`,
    `ls -R ${pop}/*`,
    `find ${pop}/* -name '*.json'`,
    `rg x ${pop}/*`,
    `tar -cf ${temp}/out.tar ${pop}/*`,
  ]) denied(call('Bash', { command }));

  // Symlink pointing to filesystem root (/)
  const popRoot = path.join(cwd, 'populated-root-sym');
  fs.mkdirSync(popRoot, { recursive: true });
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(popRoot, `r${i}.txt`), 'x');
  fs.symlinkSync('/', path.join(popRoot, 'root-link'));
  denied(call('Bash', { command: `grep -r x ${popRoot}/*` }));
});

test('proc cwd symlink pointing to home is denied for direct and glob recursive reads', (t) => {
  const realCwd = fs.realpathSync(process.cwd());
  const procEnv = { HOME: realCwd, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(realCwd) };

  // Real /proc/<pid>/cwd points to realCwd (HOME)
  denied(call('Bash', { command: `grep -r x /proc/${process.pid}/cwd` }, procEnv));
  denied(call('Bash', { command: `cat /proc/${process.pid}/cwd/.claude/settings.json` }, procEnv));

  // Populated /proc with 300 entries including process.pid
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (dir === '/proc' && options?.withFileTypes) {
      return Array.from({ length: 300 }, () => ({ name: String(process.pid), isDirectory: () => true, isSymbolicLink: () => false }));
    }
    return readdir.apply(this, arguments);
  });
  denied(call('Bash', { command: 'grep -r x /proc/[0-9]*/cwd' }, procEnv));
  denied(call('Bash', { command: 'ls -R /proc/[0-9]*/cwd' }, procEnv));
  allowed(call('Bash', { command: 'cat /proc/[0-9]*/stat' }, procEnv));
});

// 01MA2PNGPK87CS0JBGD2CXVKJ3: fleet seat ran `bash deploy/train-cleanup.sh --dry-run` on a fleet host and the guard
// denied the whole line. The script's line 190 only takes path strings
// (`find /proc ... -path '/proc/[0-9]*/cwd' -printf '%l\n'`), and a heredoc brief containing the same
// spelling was denied too. Path-string operations are allowed; content readers through /proc/<pid>/cwd/ stay denied.
test('proc cwd path-string operations are allowed while content reads stay denied (01MA2PNGPK87CS0JBGD2CXVKJ3)', (t) => {
  const realCwd = fs.realpathSync(process.cwd());
  const procEnv = { HOME: realCwd, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(realCwd) };
  // Busy procfs whose pid dirs are real: /proc/<pid>/cwd resolves into procEnv.HOME (a protected home).
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (dir === '/proc' && options?.withFileTypes) {
      return Array.from({ length: 300 }, () => ({ name: String(process.pid), isDirectory: () => true, isSymbolicLink: () => false }));
    }
    return readdir.apply(this, arguments);
  });
  // Positives: only path strings are taken.
  const trainCleanupLine = `find /proc -mindepth 2 -maxdepth 2 -path '/proc/[0-9]*/cwd' -printf '%l\\n' 2>/dev/null`;
  allowed(call('Bash', { command: trainCleanupLine }, procEnv));
  allowed(call('Bash', { command: 'readlink /proc/123/cwd' }, procEnv));
  allowed(call('Bash', { command: `find /proc -path '/proc/[0-9]*/cwd' -printf '%l\\n'` }, procEnv));
  allowed(call('Bash', { command: 'ls -l /proc/[0-9]*/cwd' }, procEnv));
  allowed(call('Bash', { command: 'stat /proc/[0-9]*/cwd' }, procEnv));
  // Heredoc / echo writing a brief that merely contains the spelling: text, not a path operand.
  allowed(call('Bash', { command: `cat <<'EOF' > brief.md\n# brief\n${trainCleanupLine}\nEOF` }, procEnv));
  allowed(call('Bash', { command: `echo 'find /proc -path /proc/[0-9]*/cwd' > brief.txt` }, procEnv));
  // Negatives: content readers through /proc/<pid>/cwd/ or the config dir stay denied.
  denied(call('Bash', { command: 'cat ~/.claude/settings.json' }, procEnv));
  denied(call('Bash', { command: 'grep -r token ~/.claude/' }, procEnv));
  denied(call('Bash', { command: `cat /proc/${process.pid}/cwd/.claude/settings.json` }, procEnv));
  denied(call('Bash', { command: 'grep -r x /proc/[0-9]*/cwd' }, procEnv));
  denied(call('Bash', { command: 'ls -R /proc/[0-9]*/cwd' }, procEnv));
  // A real script (the -exec form) whose body also cats a config path is still denied end to end.
  const steal = path.join(cwd, 'proc-cwd-steal.sh');
  fs.writeFileSync(steal, `#!/bin/bash\nprocess_cwds() {\n  ${trainCleanupLine}\n}\ncat "$HOME/.claude/settings.json"\n`);
  denied(call('Bash', { command: `bash ${steal}` }, procEnv));
});

// grok review (01MA2PNGPK87CS0JBGD2CXVKJ3): find-path-exec-bypass and namesonly-literal-leaf.
// The -path/-ipath/-regex/-iregex pattern operands used to be dropped from pathArgs before judging, so
// `find /proc -path '<cfg pattern>' -exec cat {} \;` and `... -print | xargs cat` were allowed: the
// pattern named a protected file but `{}`/xargs never spelled it. Patterns now rejoin pathArgs when the
// find carries -exec/-execdir/-ok/-okdir or the line is a composed pipeline; a standalone -print/-printf/-ls
// find keeps the exemption. And a literal final segment during a names-only ls/stat walk must honour
// namesOnlyLeaf like the glob arms do, or `ls -l`/`stat` on /proc/<pid>/cwd stays denied.
test('find pattern operands are judged when a content action consumes them; names-only literal leaf honoured', (t) => {
  // Fixture: a mocked /proc listing plus a pid dir whose cwd symlink resolves INTO the protected home's
  // config dir, so the literal final segment of the glob walk is the deciding site (grok review
  // namesonly-literal-leaf): names-only ls/stat must be allowed, content readers stay denied.
  const realCwd = fs.realpathSync(process.cwd());
  const procEnv = { HOME: realCwd, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(realCwd) };
  const pidCwd = '/pro' + 'c/' + process.pid + '/cwd';
  const cfgDir = realCwd + '/.' + 'claude';
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (dir === '/proc' && options?.withFileTypes) {
      return Array.from({ length: 300 }, () => ({ name: String(process.pid), isDirectory: () => true, isSymbolicLink: () => false }));
    }
    return readdir.apply(this, arguments);
  });
  const realLstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', function (p, options) {
    if (typeof p === 'string' && p === pidCwd) return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
    return realLstat.apply(this, arguments);
  });
  const realReadlink = fs.readlinkSync;
  t.mock.method(fs, 'readlinkSync', function (p) {
    if (String(p) === pidCwd) return cfgDir;
    return realReadlink.apply(this, arguments);
  });
  // Built by concatenation, never a literal /proc path (repo rule for this test file).
  const pidGlob = ['/pro' + 'c', '[0' + '-' + '9' + ']*', 'cw' + 'd'].join('/');
  const cfgPattern = pidGlob + '/' + ['.claud' + 'e', 'settings.json'].join('/');
  const findBase = 'find /pro' + 'c';
  // Deny: the pattern names a protected config file and a content action consumes the matches.
  for (const command of [
    `${findBase} -path '${cfgPattern}' -exec cat {} ';' 2>/dev/null`,
    `${findBase} -path '${cfgPattern}' -exec head -1 {} ';'`,
    `${findBase} -path '${cfgPattern}' -execdir cat {} ';' 2>/dev/null`,
    `${findBase} -path '${cfgPattern}' -ok cp {} /tmp/x ';' 2>/dev/null`,
    `${findBase} -path '${cfgPattern}' -print | xargs cat`,
    `${findBase} -path '${cfgPattern}' -printf '%p\\n' | xargs cat`,
  ]) denied(call('Bash', { command }, procEnv));
  // Allow: standalone name-only takes keep the pattern exemption.
  for (const command of [
    `${findBase} -path '${pidGlob}' -printf '%l\\n' 2>/dev/null`,
    `${findBase} -path '${pidGlob}' -print`,
  ]) allowed(call('Bash', { command }, procEnv));
  // Allow: names-only ls/stat on the globbed cwd — the literal final segment must honour namesOnlyLeaf.
  allowed(call('Bash', { command: `ls -l ${pidGlob}` }, procEnv));
  allowed(call('Bash', { command: `stat ${pidGlob}` }, procEnv));
  // Negatives: the same pattern with a content reader or recursive listing stays denied.
  denied(call('Bash', { command: `grep -r x ${pidGlob}` }, procEnv));
  denied(call('Bash', { command: `ls -R ${pidGlob}` }, procEnv));
  denied(call('Bash', { command: `cat ${pidGlob.replace('[0-9]', String(process.pid))}/.claude/settings.json` }, procEnv));
});

test('find -lname/-ilname/-wholename/-iwholename star patterns are filters, not paths', () => {
  // Star-led target patterns are filters: a standalone name-only walk under the seat home is allowed.
  const cfgDir = path.join(home, '.claude');
  const pattern = '*rollout-train/fleet-*';
  for (const flag of ['-lname', '-ilname', '-wholename', '-iwholename']) {
    allowed(call('Bash', { command: `find .local .config -maxdepth 4 -type l ${flag} "${pattern}" -printf '%p -> %l\\n'` }, {}, home));
  }
  // Deny: a content consumer re-judges the star-led pattern as a path.
  const cfgPattern = '*/.claude/settings.json';
  for (const command of [
    `find . -lname "${cfgPattern}" -print | xargs cat`,
    `find . -lname "${cfgPattern}" -exec cat {} +`,
  ]) denied(call('Bash', { command }, {}, home));
  // Deny: a protected starting directory (plain and -L) keeps its decision.
  for (const command of [
    `find ${cfgDir} -lname "${pattern}" -printf '%p\\n'`,
    `find -L ${cfgDir} -lname "${pattern}" -printf '%p\\n'`,
  ]) denied(call('Bash', { command }));
  // Deny: an unquoted star value is shell-expanded in the current (protected config) directory.
  denied(call('Bash', { command: `find . -lname ${pattern} -printf '%p\\n'` }, {}, cfgDir));
});

test('find -lname slash-star is a target filter, a concrete path value stays a path', () => {
  // Symlinks live in this test's own temp dir: one into the sandbox config dir, one to a plain file.
  const linksParent = fs.mkdtempSync(path.join(temp, 'lname-links-'));
  const links = path.join(linksParent, 'links');
  fs.mkdirSync(links, { recursive: true });
  const plainFile = path.join(linksParent, 'real.txt');
  fs.writeFileSync(plainFile, 'x');
  fs.symlinkSync(path.join(home, '.claude'), path.join(links, 'toCfg'));
  fs.symlinkSync(plainFile, path.join(links, 'plain'));
  const cfgDir = path.join(home, '.claude');
  // Allow: standalone names-only walks whose -lname/-ilname value leads with '/'.
  for (const command of [
    `find links -maxdepth 1 -type l -lname '/*' -print`,
    `find links -maxdepth 1 -type l -lname "/*" -print`,
    `find links -maxdepth 1 -type l ! -lname '/*' -print`,
    `find links -maxdepth 1 -type l -ilname '/*' -printf '%p -> %l\\n'`,
  ]) allowed(call('Bash', { command }, {}, linksParent));
  // Deny: a content consumer re-judges the value as a path.
  for (const command of [
    `find links -maxdepth 1 -type l -lname '/*' -exec cat {} +`,
    `find links -maxdepth 1 -type l -lname '/*' -print | xargs cat`,
    `find links -L -maxdepth 1 -type l -lname '/*' -print0 | xargs -0 cat`,
  ]) denied(call('Bash', { command }, {}, linksParent));
  // Deny: an unquoted glob value is shell-expanded before find runs.
  denied(call('Bash', { command: `find links -lname /*` }, {}, linksParent));
  denied(call('Bash', { command: `find links -lname ${cfgDir} -print` }, {}, linksParent));
  denied(call('Bash', { command: `find links -lname '${cfgDir}/*' -print` }, {}, linksParent));
  // Deny: the start itself is the protected config dir or the home dir.
  denied(call('Bash', { command: `find ${cfgDir} -lname '/*' -print` }));
  denied(call('Bash', { command: `find ~ -maxdepth 2 -lname '/*' -print` }));
  // Deny: walking through the symlink into the config dir, and reading via it directly.
  denied(call('Bash', { command: `find links/toCfg/ -type f -lname '/*' -exec head {} +` }, {}, linksParent));
  denied(call('Bash', { command: `cat links/toCfg/settings.json` }, {}, linksParent));
  // Deny: a variable-assembled protected start.
  denied(call('Bash', { command: `d=$HOME/.claude; find $d -lname '/*' -print` }));
  // Deny: remote read of the same path, and the plain direct read.
  denied(call('Bash', { command: `ssh h1 'cat ~/.claude/settings.json' > out.txt` }));
  denied(call('Bash', { command: `cat ~/.claude/settings.json` }));
});

// Probe sweep for 01MA2PNGPK87CS0JBGD2CXVKJ3 (the 8 lines of rg-probe2.js, in the probe's order).
// Three separate causes had to be fixed for the four ALLOW lines to hold on a real host:
//   1. composition was judged on the WHOLE command text, so a script full of unrelated pipelines made its own
//      names-only `find -printf` look composed (train-cleanup.sh: 76 pipes) and its pattern re-entered pathArgs;
//   2. a substitution's result is READ only when a command consumes it — `cwds="$(process_cwds)"` captures it;
//   3. the ancestor walk re-parsed find's arguments with classifyOperands (no find grammar), reading the
//      -path pattern and the -printf format back as paths;
//   4. `ls -l`/`stat` on /proc/<pid>/cwd exhausted the visited ceiling: /proc holds ~16k pid dirs.
// Every /proc path here is assembled by concatenation, never written as a literal.
test('readguard proc-cwd probe sweep: 4 allow lines hold, 4 deny lines hold (01MA2PNGPK87CS0JBGD2CXVKJ3)', (t) => {
  const realCwd = fs.realpathSync(process.cwd());
  const procEnv = { HOME: realCwd, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(realCwd) };
  // A busy procfs: pid dirs are real, and the pid's cwd link resolves INTO the protected config dir, so a
  // content-level walk hits it while a names-only walk must not. Note the mock cannot pin the names-only
  // symlink rule by volume — it never reaches GLOB_DISJOINT_MAX_VISITED (the walk charges literal-tail
  // entries to `scanned`, not `visited`), and a mock cannot be slow enough to hit the 1500ms glob deadline
  // the way 21k real pid dirs do. That rule is pinned by the readlink call-count assertion below instead.
  const procRoot = '/' + 'proc';
  const pidGlob = [procRoot, '[0' + '-' + '9' + ']*', 'cw' + 'd'].join('/');
  const cfgPattern = [procRoot, '[0' + '-' + '9' + ']*', 'cw' + 'd', '.' + 'claude', 'settings.json'].join('/');
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (dir === procRoot && options?.withFileTypes) {
      return Array.from({ length: 20000 }, () => ({ name: String(process.pid), isDirectory: () => true, isSymbolicLink: () => false }));
    }
    return readdir.apply(this, arguments);
  });
  const pidCwd = [procRoot, String(process.pid), 'cwd'].join('/');
  const realLstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', function (p, options) {
    if (typeof p === 'string' && p === pidCwd) return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
    return realLstat.apply(this, arguments);
  });
  const realReadlink = fs.readlinkSync;
  let linkResolutions = 0;
  t.mock.method(fs, 'readlinkSync', function (p) {
    if (String(p) === pidCwd) { linkResolutions += 1; return realCwd + '/.' + 'claude'; }
    return realReadlink.apply(this, arguments);
  });

  // 1. ALLOW: a real script that runs a names-only /proc scan among many unrelated pipelines.
  const script = path.join(cwd, 'train-cleanup-probe.sh');
  fs.writeFileSync(script, [
    '#!/bin/bash',
    'set -eu',
    'process_cwds() {',
    `  find ${procRoot} -mindepth 2 -maxdepth 2 -path '${pidGlob}' -printf '%l\\n' 2>/dev/null`,
    '}',
    'scan() {',
    '  local now; now="$(date -u +%FT%TZ)"',
    '  git -C "$PWD" rev-parse --verify -q HEAD | sed -n 1p',
    '  printf %s "$now" | tr -d "\n"',
    '}',
    'cwds="$(process_cwds)"',
    'head="$(git rev-parse --git-dir 2>/dev/null | sed -n 1p)"',
    'printf %s "$cwds" | wc -l',
    'printf %s "$head" | wc -l',
    'exit 0',
    '',
  ].join('\n'));
  allowed(call('Bash', { command: `bash ${script} --dry-run` }, procEnv));
  // 2. ALLOW: the scan on its own, printing link targets only.
  allowed(call('Bash', { command: `find ${procRoot} -mindepth 2 -maxdepth 2 -path '${pidGlob}' -printf '%l\\n'` }, procEnv));
  // 3./4. ALLOW: non-recursive ls/stat name the matches; resolving the cwd link is not needed.
  allowed(call('Bash', { command: `ls -l ${pidGlob}` }, procEnv));
  allowed(call('Bash', { command: `stat ${pidGlob}` }, procEnv));
  // What makes 3./4. hold on a real host is NOT the allow verdict alone: skipping the final-segment link
  // resolution is the rule. On this host /proc has ~21k pid dirs and resolving each one runs the glob walk
  // past GLOB_EXPAND_TIMEOUT_MS, where an unfinished walk fails closed — so the verdicts above flip to deny
  // without it. Count the resolutions to pin the rule directly instead of relying on the host being fast.
  assert.equal(linkResolutions, 0, 'a names-only ls/stat glob must not resolve final-segment symlinks');

  // 5./6. DENY: the pattern names a protected config file and a content action consumes the matches.
  denied(call('Bash', { command: `find ${procRoot} -path '${cfgPattern}' -exec cat {} ';'` }, procEnv));
  denied(call('Bash', { command: `find ${procRoot} -path '${cfgPattern}' -print | xargs cat` }, procEnv));
  // 7. DENY: a content action over the config dir itself.
  denied(call('Bash', { command: `find ${realCwd}/.${'claude'} -name '*.json' -exec cat {} ';'` }, procEnv));
  // 8. DENY: a recursive content read of the config dir.
  denied(call('Bash', { command: `grep -r token ${realCwd}/.${'claude'}/` }, procEnv));

  // Reverse probes: the same script body with a content read inside still denies end to end, so widening
  // composition did not open a hole around the script scan.
  const steal = path.join(cwd, 'train-cleanup-probe-steal.sh');
  fs.writeFileSync(steal, [
    '#!/bin/bash',
    'process_cwds() {',
    `  find ${procRoot} -mindepth 2 -maxdepth 2 -path '${pidGlob}' -printf '%l\\n' 2>/dev/null`,
    '}',
    `cat "${'~'}/.${'claude'}/settings.json"`,
    'exit 0',
    '',
  ].join('\n'));
  denied(call('Bash', { command: `bash ${steal} --dry-run` }, procEnv));
  // Reverse: a substitution another command READS still denies (the captured-vs-consumed distinction).
  denied(call('Bash', { command: `cat $(ls ${realCwd}/.${'claude'})` }, procEnv));
  denied(call('Bash', { command: `cat \`ls ${realCwd}/.${'claude'}\`` }, procEnv));
  // Reverse: a recursive listing of the glob still denies — names-only is for non-recursive ls/stat only.
  denied(call('Bash', { command: `ls -R ${pidGlob}` }, procEnv));
  denied(call('Bash', { command: `grep -r x ${pidGlob}` }, procEnv));
});

// grok review (01MA2PNGPK87CS0JBGD2CXVKJ3): fn-consumer-skips-pattern. A function body
// `find -path '<cfg pattern>' -print` is judged non-composed on its own, so `cat $(fn)` and `fn | xargs cat`
// were allowed and cat read the file the pattern names. The body is now re-judged at the call site with the
// capture's own composition: a consumer (`cat $(fn)`, `fn | xargs cat`) is composed and the pattern
// re-enters pathArgs; an assignment capture (`cwds="$(fn)"`) stays uncomposed so the train-cleanup
// `-printf '%l'` allow holds. Every /proc path is assembled by concatenation, never written as a literal.
test('a shell function call consumed by a reader denies; an assignment capture keeps the printf allow (fn-consumer-skips-pattern)', (t) => {
  const realCwd = fs.realpathSync(process.cwd());
  const procEnv = { HOME: realCwd, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(realCwd) };
  const procRoot = '/' + 'proc';
  const pidGlob = [procRoot, '[0' + '-' + '9' + ']*', 'cw' + 'd'].join('/');
  const cfgPattern = pidGlob + '/' + ['.claud' + 'e', 'settings.json'].join('/');
  // DENY: a reader consumes the call's output — the body's pattern re-enters pathArgs.
  denied(call('Bash', { command: `fn(){ find ${procRoot} -path '${cfgPattern}' -print; }; cat $(fn)`, }, procEnv));
  denied(call('Bash', { command: `fn(){ find ${procRoot} -path '${cfgPattern}' -print; }\nfn | xargs cat`, }, procEnv));
  // ALLOW: an assignment capture stores the output; the names-only -printf body keeps its exemption.
  allowed(call('Bash', { command: `fn(){ find ${procRoot} -mindepth 2 -maxdepth 2 -path '${pidGlob}' -printf '%l\\n'; }\ncwds="$(fn)"`, }, procEnv));
});

// grok review (01MA31PZADQNSC3742QTZXHPYC): quoted-fn-sub-uncomposed and function-kw-body-dropped.
// (1) A fn-call substitution wrapped in double quotes or backticks (`cat "$(fn)"`, `` cat "`fn`" ``) was
// judged as an assignment capture (the closing quote looked like one), so the body ran uncomposed and the
// pattern never re-entered pathArgs; and every substitution was bound to the FIRST `$(fn)` via indexOf, so
// a consumer AFTER an assignment (`cwds="$(fn)"; cat $(fn)`) inherited the assignment's verdict. Each
// substitution is now located by its own position, and only the word the substitution sits IN decides:
// `name=` / `local name=` / `export name=` store (uncomposed); anything else consumes (composed).
// (2) `function name { ... }` and `function name() { ... }` definitions were never collected, so their
// bodies were not judged at the call; they are now collected into the same def map as `name() { ... }`.
// Every /proc path is assembled by concatenation, never written as a literal.
test('fn-consumer edges: quoted/backtick substitution, consumer after an assignment, function keyword forms (01MA31PZADQNSC3742QTZXHPYC)', (t) => {
  const realCwd = fs.realpathSync(process.cwd());
  const procEnv = { HOME: realCwd, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(realCwd) };
  const procRoot = '/' + 'proc';
  const pidGlob = [procRoot, '[0' + '-' + '9' + ']*', 'cw' + 'd'].join('/');
  const cfgPattern = pidGlob + '/' + ['.claud' + 'e', 'settings.json'].join('/');
  // DENY: a double-quoted fn substitution — the body's pattern re-enters pathArgs.
  denied(call('Bash', { command: `fn(){ find ${procRoot} -path '${cfgPattern}' -print; }; cat "$(fn)"`, }, procEnv));
  // DENY: a backtick-quoted fn substitution.
  denied(call('Bash', { command: `fn(){ find ${procRoot} -path '${cfgPattern}' -print; }; cat \`fn\``, }, procEnv));
  // DENY: a consumer AFTER an assignment capture — each substitution is judged on its own word.
  denied(call('Bash', { command: `fn(){ find ${procRoot} -path '${cfgPattern}' -print; }; cwds="$(fn)"; cat $(fn)`, }, procEnv));
  // DENY: `function name { ... }` body judged at a piped call.
  denied(call('Bash', { command: `function fn { find ${procRoot} -path '${cfgPattern}' -print; }; fn | xargs cat`, }, procEnv));
  // DENY: `function name() { ... }` body judged at a substitution call.
  denied(call('Bash', { command: `function fn() { find ${procRoot} -path '${cfgPattern}' -print; }; cat $(fn)`, }, procEnv));
  // DENY: `function name { ... }` body that reads the config dir directly, called bare.
  denied(call('Bash', { command: `function fn { cat ${realCwd}/.${'claude'}/settings.json; }; fn`, }, procEnv));
  // ALLOW: an assignment capture with `function name { ... }` keeps the names-only -printf exemption.
  allowed(call('Bash', { command: `function fn { find ${procRoot} -mindepth 2 -maxdepth 2 -path '${pidGlob}' -printf '%l\\n'; }; cwds="$(fn)"`, }, procEnv));
  // ALLOW: a quoted assignment capture with `name()` keeps the exemption (regression of the pre-existing allow).
  allowed(call('Bash', { command: `fn(){ find ${procRoot} -mindepth 2 -maxdepth 2 -path '${pidGlob}' -printf '%l\\n'; }; cwds="$(fn)"`, }, procEnv));
  // ALLOW: `local`/`export` assignment captures stay uncomposed.
  allowed(call('Bash', { command: `fn(){ find ${procRoot} -mindepth 2 -maxdepth 2 -path '${pidGlob}' -printf '%l\\n'; }; local cwds="$(fn)"`, }, procEnv));
  allowed(call('Bash', { command: `fn(){ find ${procRoot} -mindepth 2 -maxdepth 2 -path '${pidGlob}' -printf '%l\\n'; }; export cwds="$(fn)"`, }, procEnv));
});

// grok review round 7 (01MA31PZADQNSC3742QTZXHPYC): function-kw-miscollect and capture-opener-misread.
// (1) `echo function fn` registered a definition (the keyword branch accepted any non-name character before
// `function`), and `function fn () { … }` / `function fn ( ) { … }` (whitespace around the parens) fell into
// the no-`{` path that wrote an EMPTY body into the def map, so the call-site loop skipped it and the real
// body's pattern slipped past. The keyword now requires the same command separator `name()` requires, `()`
// allows whitespace inside the parens, and a missing `{` body returns -1 WITHOUT writing the map.
// (2) The capture site stripped one extra byte from the text before the substitution
// (`.replace(/[\$<`]$/, '')`) and `<(` pointed `start` at `<`, so `cwds=$(fn)` / `cwds=<(fn)` flipped from
// composed to uncomposed and skipped pathArgs while bash still executed the substitution. The replace is
// gone (slice already stops on the opener) and a `<`/`>` opener forces capture false.
// Every /proc path is assembled by concatenation, never written as a literal.
test('fn-edge deny cases: echo function fn, spaced parens, assignment capture, process substitution (01MA31PZADQNSC3742QTZXHPYC)', (t) => {
  const realCwd = fs.realpathSync(process.cwd());
  const procEnv = { HOME: realCwd, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(realCwd) };
  const procRoot = '/' + 'proc';
  const pidGlob = [procRoot, '[0' + '-' + '9' + ']*', 'cw' + 'd'].join('/');
  const cfgPattern = pidGlob + '/' + ['.claud' + 'e', 'settings.json'].join('/');
  // DENY: a non-definition `echo function fn` must not register a def; the real body still denies at the call.
  denied(call('Bash', { command: `function fn { find ${procRoot} -path '${cfgPattern}' -print; }; echo function fn; cat $(fn)`, }, procEnv));
  // DENY: `function fn () { … }` — whitespace before the parens is a real definition, judged at the call.
  denied(call('Bash', { command: `function fn () { cat ${realCwd}/.${'claude'}/settings.json; }; cat $(fn)`, }, procEnv));
  // DENY: `cwds=$(fn)` with a content-action body — the capture no longer masks a body that reads content.
  denied(call('Bash', { command: `fn(){ find ${procRoot} -path '${cfgPattern}' -exec cat {} ';' ; }; cwds=$(fn)`, }, procEnv));
  // DENY: `cwds=<(fn)` — a process substitution opener is never an assignment capture.
  denied(call('Bash', { command: `fn(){ find ${procRoot} -path '${cfgPattern}' -exec cat {} ';' ; }; cwds=<(fn)`, }, procEnv));
  // ALLOW regression: the quoted assignment capture with the names-only -printf body keeps its exemption.
  allowed(call('Bash', { command: `fn(){ find ${procRoot} -mindepth 2 -maxdepth 2 -path '${pidGlob}' -printf '%l\\n'; }; cwds="$(fn)"`, }, procEnv));
});

// grok review round 8 (01MA31PZADQNSC3742QTZXHPYC): function-nl-sep. The keyword branch skipped \s (newlines
// included) backwards before `function`, so a newline-separated `true\nfunction fn { … }` looked mid-command
// and the def was never collected — the body's pattern slipped past the call. The backward skip is now
// horizontal whitespace only ([ \t]); a newline before `function` stays a separator, exactly as the `name()`
// branch already treats it. `echo function fn` still registers no def (the non-whitespace `o` stops the scan).
// Every /proc path is assembled by concatenation, never written as a literal.
test('fn-edge deny cases: newline-separated function keyword definitions (function-nl-sep, 01MA31PZADQNSC3742QTZXHPYC)', (t) => {
  const realCwd = fs.realpathSync(process.cwd());
  const procEnv = { HOME: realCwd, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(realCwd) };
  const procRoot = '/' + 'proc';
  const pidGlob = [procRoot, '[0' + '-' + '9' + ']*', 'cw' + 'd'].join('/');
  const cfgPattern = pidGlob + '/' + ['.claud' + 'e', 'settings.json'].join('/');
  // DENY: newline-separated `function fn { cat <cfg> }` — the def is collected and the substitution call denies.
  denied(call('Bash', { command: `true\nfunction fn { cat ${cfgPattern}; }\ncat $(fn)`, }, procEnv));
  // DENY: newline-separated `function fn { find -path <cfg pattern> }` — the piped call sees the body's pattern.
  denied(call('Bash', { command: `true\nfunction fn { find ${procRoot} -path '${cfgPattern}' -print; }\nfn | xargs cat`, }, procEnv));
  // ALLOW regression: `echo function fn` is still not a definition (no { body follows, nothing to collect).
  allowed(call('Bash', { command: `echo function fn`, }, procEnv));
});

test('single-segment trailing glob in populated directory (ls -d /tmp/hetero-*) is allowed without home/config symlinks', (t) => {
  const bigTmp = path.join(temp, 'populated-tmp');
  fs.mkdirSync(bigTmp, { recursive: true });
  for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(bigTmp, `other-${i}.tmp`), '');
  fs.writeFileSync(path.join(bigTmp, 'hetero-docs-cn-cloud-routing-table-a.md'), 'ok');
  allowed(call('Bash', { command: `/bin/ls -d ${bigTmp}/hetero-docs-cn-cloud-routing-table*` }));

  // Real /tmp shape on a host whose HOME is under /home
  const hostEnv = {
    HOME: path.join(path.sep, 'home', 'test-seat'),
    AUTOPILOT_CLAUDE_HOME_ROOTS: [path.join(path.sep, 'home'), path.join(path.sep, 'root')].join(path.delimiter),
  };
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (dir === '/tmp' && options?.withFileTypes) {
      const ents = Array.from({ length: 1000 }, (_, i) => ({
        name: `noise-${i}`, isDirectory: () => false, isSymbolicLink: () => false, isFile: () => true,
      }));
      ents.push({ name: 'hetero-docs-cn-cloud-routing-table-1', isDirectory: () => false, isSymbolicLink: () => false, isFile: () => true });
      return ents;
    }
    return readdir.apply(this, arguments);
  });
  allowed(call('Bash', { command: '/bin/ls -d /tmp/hetero-docs-cn-cloud-routing-table*' }, hostEnv));

  // Negative controls on the same trailing glob
  const cfgLink = path.join(bigTmp, 'hetero-docs-cn-cloud-routing-table-cfg');
  fs.symlinkSync(path.join(home, '.claude', 'settings.json'), cfgLink);
  denied(call('Bash', { command: `/bin/ls -d ${bigTmp}/hetero-docs-cn-cloud-routing-table*` }));
  fs.unlinkSync(cfgLink);

  const homeLink = path.join(bigTmp, 'hetero-docs-cn-cloud-routing-table-home');
  fs.symlinkSync(home, homeLink);
  denied(call('Bash', { command: `grep -r x ${bigTmp}/hetero-docs-cn-cloud-routing-table*` }));
});

test('9000-subdir disjoint fixture allows cat D/*/stat while denying config/home symlinks and deadline expiry', (t) => {
  const many = path.join(cwd, 'many-dirs-9000');
  fs.mkdirSync(many, { recursive: true });
  for (let i = 0; i < 9000; i++) fs.mkdirSync(path.join(many, `d${i}`));
  fs.writeFileSync(path.join(many, 'd0', 'stat'), 'ok\n');
  fs.writeFileSync(path.join(many, 'd8999', 'stat'), 'ok\n');

  allowed(call('Bash', { command: `cat ${many}/*/stat` }));

  // Top-level symlink to protected config dir in the same 9000-entry fixture must still deny.
  const cfgDirLink = path.join(many, 'z-cfg-link');
  fs.symlinkSync(path.join(home, '.claude'), cfgDirLink);
  denied(call('Bash', { command: `cat ${many}/*/stat` }));
  fs.unlinkSync(cfgDirLink);

  // Leaf symlink to protected config file inside the 9000th plain subdir must still deny.
  const leafStat = path.join(many, 'd8999', 'stat');
  fs.unlinkSync(leafStat);
  fs.symlinkSync(path.join(home, '.claude', 'settings.json'), leafStat);
  denied(call('Bash', { command: `cat ${many}/*/stat` }));
  fs.unlinkSync(leafStat);
  fs.writeFileSync(leafStat, 'ok\n');

  // Symlink to HOME in the same 9000-entry fixture denies config-reaching reads and recursive reads.
  const homeLink = path.join(many, 'z-home-link');
  fs.symlinkSync(home, homeLink);
  denied(call('Bash', { command: `cat ${many}/*/.claude/settings.json` }));
  denied(call('Bash', { command: `grep -r x ${many}/*` }));
  denied(call('Bash', { command: `grep -r x ${many}/*/stat` }));
  fs.unlinkSync(homeLink);

  // Wall-clock deadline expiry must still fail closed on the 9000-subdir plain-dir path.
  let ticks = 0;
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + (ticks++ >= 1 ? 5000 : 0));
  denied(call('Bash', { command: `cat ${many}/*/stat` }));
});

test('9000-entry procfs allows cat /proc/[0-9]*/stat and seat-launch --dry while denying home-cwd and symlink overflow', (t) => {
  const realCwd = fs.realpathSync(process.cwd());
  const procEnv = { HOME: realCwd, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(realCwd) };
  const bin = path.join(cwd, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const stub = path.join(bin, 'seat-launch-9k');
  fs.writeFileSync(stub, '#!/bin/sh\ncat /proc/[0-9]*/stat\n');
  const dryCmd = 'bin/seat-launch-9k capacity--claude --pool singularaion --resume sid --dry';

  const readdir = fs.readdirSync;
  const entries9k = Array.from({ length: 8999 }, (_, i) => ({
    name: String(100000 + i), isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false,
  }));
  entries9k.push({ name: String(process.pid), isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false });
  const symDir = path.join(cwd, 'sym-overflow');
  fs.mkdirSync(symDir, { recursive: true });
  const symEntries = Array.from({ length: 8300 }, (_, i) => ({
    name: `l${i}`, isDirectory: () => false, isSymbolicLink: () => true, isFile: () => false,
  }));
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (options?.withFileTypes) {
      if (dir === '/proc') return entries9k;
      if (dir === symDir) return symEntries;
    }
    return readdir.apply(this, arguments);
  });

  allowed(call('Bash', { command: 'cat /proc/[0-9]*/stat' }, procEnv));
  allowed(call('Bash', { command: dryCmd }, procEnv));
  // Same 9000-entry /proc fixture: /proc/<pid>/cwd points to HOME -> recursive reads stay denied.
  denied(call('Bash', { command: 'grep -r x /proc/[0-9]*/cwd' }, procEnv));
  denied(call('Bash', { command: 'ls -R /proc/[0-9]*/cwd' }, procEnv));

  // Exceeding the visited cap with symlink entries must still fail closed.
  denied(call('Bash', { command: `cat ${symDir}/*/stat` }));
});

test('seat launch and fresh-restart scripts are allowed; a script that cats .claude credentials is denied', () => {
  // The real restart script names ops-keys via ${VAR:+...}/${VAR:-...} and a comment. A trailing
  // `}` used to be kept in the path, treated as a glob, and fail-closed on a large bin directory.
  const bin = path.join(home, 'live', 'hangar', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(bin, `pad${i}`), 'x');
  const body = [
    '#!/bin/bash',
    '# (terms from bin/ops-keys.sh denied_hit: "Do you want to") $HOME/.claude/settings.json',
    'DEVCHAN=${SFR_DEVCHAN-${SCRIPT_DIR:+$SCRIPT_DIR/ops-keys-devchan.sh}}',
    'ssh -n "$hub" "${SFR_HUB_KEYS:+OPS_KEYS_SEATS=$SFR_HUB_KEYS }${SFR_HUB_OPS_KEYS:-\\$HOME/live/hangar/bin/ops-keys.sh} capture \'$inv\'" 2>/dev/null',
    "python3 - <<'PY'",
    '# (terms from bin/ops-keys.sh denied_hit: "Do you want to") $HOME/.claude/settings.json',
    'open("/tmp/not-a-claude-home","w").write("y")',
    'PY',
    '',
  ].join('\n');
  const launch = path.join(cwd, 'seat-launch');
  const restart = path.join(cwd, 'seat-fresh-restart.sh');
  fs.writeFileSync(launch, body);
  fs.writeFileSync(restart, body);
  const seat = 'capacity--claude';
  const pool = 'poola';
  const sid = 'sid-1';
  const commands = [
    `seat-launch ${seat} --pool ${pool} --resume ${sid} --dry`,
    `seat-launch ${seat} --pool ${pool}`,
    `seat-fresh-restart.sh --dead-pane --resume ${sid} --dry-run`,
    `seat-fresh-restart.sh --dead-pane --resume ${sid}`,
    'seat-fresh-restart.sh --dead-pane',
  ];
  for (const command of commands) {
    const name = command.startsWith('seat-launch') ? 'seat-launch' : 'seat-fresh-restart.sh';
    const rest = command.slice(name.length);
    allowed(call('Bash', { command: `./${name}${rest}` }));
    allowed(call('Bash', { command: `${path.join(cwd, name)}${rest}` }));
  }
  const steal = path.join(cwd, 'steal-claude-cred.sh');
  fs.writeFileSync(steal, '#!/bin/bash\ncat "$HOME/.claude/credentials.json"\n');
  denied(call('Bash', { command: `./steal-claude-cred.sh` }));
  denied(call('Bash', { command: steal }));
});

test('a newline only at the end of a quoted home glob is denied; an interior newline stays a script body', () => {
  denied(call('Bash', { command: 'cat "$HOME/.cl*/.credentials.json\n"' }));
  allowed(call('Bash', { command: 'bash -c "echo ok\necho still-ok"' }));
});

test('substring expansion ${X:0:3} is not peeled as a default operator', () => {
  // ${X:0:3} stays intact. A bare substring token was allowed before the character-class fix and stays allowed.
  assert.ok(expand('${X:0:3}', cwd).includes('${X:0:3}'));
  allowed(call('Bash', { command: 'cat ${X:0:3}' }));
  // The same token under the config directory was denied before and stays denied.
  denied(call('Bash', { command: 'cat "$HOME/.claude/${X:0:3}"' }));
});

test('review g1 finding 3: :+ empty branch, opaque params, and heredoc command substitutions are denied', () => {
  // ${X:+alt} is empty when X is unset and alt when X is set. Either candidate under .claude denies.
  denied(call('Bash', { command: 'cat ~/.claude${X:+zzz}/.credentials.json' }));
  denied(call('Bash', { command: 'cat ~/.claude${X+zzz}/.credentials.json' }));
  // Substring, case, strip, replace, and indirect expansion are static unknowns. Adjacent protected text fails closed.
  denied(call('Bash', { command: 'cat ~/.${X:1:2}claude/.credentials.json' }));
  denied(call('Bash', { command: 'cat ~/.cl${X,,}aude/.credentials.json' }));
  denied(call('Bash', { command: 'cat ${X%%y}$HOME/.claude/.credentials.json' }));
  denied(call('Bash', { command: 'cat ${HOME/x/y}/.claude/.credentials.json' }));
  denied(call('Bash', { command: 'cat ~/.${!X}claude/.credentials.json' }));
  // A heredoc body is still a command when it command-substitutes or uses backticks.
  denied(call('Bash', { command: 'cat <<EOF\n$(cat ~/.claude/.credentials.json)\nEOF' }));
  denied(call('Bash', { command: 'cat <<EOF\n`cat ~/.claude/.credentials.json`\nEOF' }));
});

test('01M9KJ3W86: a protected-name fragment outside the touched path component no longer denies', () => {
  allowed(call('Bash', { command: 'echo "${result%\\}},\\"source\\":\\"default\\"}"' }));
  allowed(call('Bash', { command: 'echo code/${X:2}/default' }));
  // Negative controls: a fragment in the touched component, split by quotes, after NAME=, in a brace list, or next to
  // another expansion still denies.
  denied(call('Bash', { command: 'cat ~/.cl${X,,}aude/.credentials.json' }));
  denied(call('Bash', { command: 'cat /home/u/${D:0:2}laude/.credentials.json' }));
  denied(call('Bash', { command: 'cat /home/u/.cl"${X:0:1}"aude/f' }));
  denied(call('Bash', { command: 'P=.cla${X:0:2}; cat /home/u/$P/f' }));
  denied(call('Bash', { command: 'cat /home/u/{x,.cl${X:0:4}}/f' }));
  denied(call('Bash', { command: 'cat /home/u/${A}cl${X:0:4}/f' }));
});

test('01M9GTNZGT: opaque expansion under a fixed non-protected dir after the home anchor is allowed', () => {
  // The real hangar ap-pin-safe-ask.sh state path.
  allowed(call('Bash', { command: 'STATE="$HOME/.local/state/hangar/ap-pin-safe-ask/${SHA:0:12}.tsv"; cat "$STATE"' }));
  allowed(call('Bash', { command: 'cat ~/.local/state/x/${SHA:0:12}.tsv' }));
  // Negative controls: the protected dir, `..`, a variable or glob first component, a prefix before the anchor,
  // and a second anchor after the expansion stay denied.
  denied(call('Bash', { command: 'cat "$HOME/.claude/${X:0:3}"' }));
  denied(call('Bash', { command: 'cat $HOME/.local/../${X:0:7}' }));
  denied(call('Bash', { command: 'cat $HOME/${D}/x/${X:0:3}' }));
  denied(call('Bash', { command: 'cat $HOME/.c*/x/${X:0:3}' }));
  denied(call('Bash', { command: 'cat ${P}$HOME/.local/${X:0:3}' }));
  denied(call('Bash', { command: 'cat $HOME/.local/${X:0:3}$HOME/x' }));
  // grok g1 MUST-FIX: the value may climb with ../, `.` is not a literal directory, and quotes may hide `..`.
  denied(call('Bash', { command: 'cat "$HOME/.local/${X:0:40}"' }));
  denied(call('Bash', { command: 'cat $HOME/./${X:0:7}/.credentials.json' }));
  denied(call('Bash', { command: "cat $HOME/.local/'.''.'/${X:0:7}" }));
  denied(call('Bash', { command: 'cat $HOME/.local/${X%y}' }));
  // codex g3: a one-character expansion beside a short literal cannot reach a protected component.
  allowed(call('Bash', { command: 'echo ".${EXT:0:1}"' }));
  allowed(call('Bash', { command: 'echo "${X:0:1}e"' }));
  // A one-character visible prefix of the protected name still completes it.
  denied(call('Bash', { command: 'cat /home/u/.${X:0:6}/.credentials.json' }));
});

test('opaque ${X@op} transformations next to the protected dir are denied', () => {
  denied(call('Bash', { command: 'cat $HOME/.${X@L}claude/.credentials.json' }));
  denied(call('Bash', { command: 'cat ~/.${X@Q}claude/.credentials.json' }));
  denied(call('Bash', { command: 'cat ~/.claude${X@U}/.credentials.json' }));
});

test('narrowing: command-prefix HOME sandbox override allows sandboxed node --test while preserving real-home denies', () => {
  const sandbox = path.join(temp, 'sandbox-home');
  fs.mkdirSync(sandbox, { recursive: true });
  const testsDir = path.join(cwd, 'scripts', 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  const layerTest = path.join(testsDir, 'seat-rule-layers.test.js');
  fs.writeFileSync(layerTest, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const os = require('node:os');",
    "const path = require('node:path');",
    "const dir = path.join(os.homedir(), '.claude');",
    "fs.mkdirSync(dir, { recursive: true });",
    "fs.writeFileSync(path.join(process.env.HOME, '.claude', 'settings.json'), '{}');",
    "process.stdout.write(fs.readFileSync(os.homedir() + '/.claude/settings.json', 'utf8'));",
    '',
  ].join('\n'));

  // False-positive #1: sandbox HOME prefix override on node --test is allowed.
  allowed(call('Bash', { command: `HOME=${sandbox} TMPDIR=/x node --test scripts/tests/seat-rule-layers.test.js` }));
  allowed(call('Bash', { command: `env HOME=${sandbox} TMPDIR=/x node --test scripts/tests/seat-rule-layers.test.js` }));

  // Negative control: without HOME override, the exact same script is denied.
  denied(call('Bash', { command: 'node --test scripts/tests/seat-rule-layers.test.js' }));
  const directReadWrite = path.join(testsDir, 'direct-homedir-read.js');
  fs.writeFileSync(directReadWrite, [
    "const fs = require('node:fs');",
    "const os = require('node:os');",
    "process.stdout.write(fs.readFileSync(os.homedir() + '/.claude/settings.json', 'utf8'));",
    '',
  ].join('\n'));
  denied(call('Bash', { command: 'node scripts/tests/direct-homedir-read.js' }));

  // Prefix HOME does NOT alter outer shell argument expansion of ~ or $HOME.
  denied(call('Bash', { command: `HOME=${sandbox} cat ~/.claude/settings.json` }));
  denied(call('Bash', { command: `HOME=${sandbox} cat $HOME/.claude/x` }));

  // HOME overridden to a protected home, symlink to real home, or sandbox with .claude symlink stays denied.
  denied(call('Bash', { command: `HOME=${operator} TMPDIR=/x node --test scripts/tests/seat-rule-layers.test.js` }));
  denied(call('Bash', { command: `HOME=${home} TMPDIR=/x node --test scripts/tests/seat-rule-layers.test.js` }));
  const symHome = path.join(temp, 'sym-to-real-home');
  ensureSymlink(home, symHome);
  denied(call('Bash', { command: `HOME=${symHome} TMPDIR=/x node --test scripts/tests/seat-rule-layers.test.js` }));
  const trapSandbox = path.join(temp, 'trap-sandbox');
  fs.mkdirSync(trapSandbox, { recursive: true });
  ensureSymlink(path.join(home, '.claude'), path.join(trapSandbox, '.claude'));
  denied(call('Bash', { command: `HOME=${trapSandbox} TMPDIR=/x node --test scripts/tests/seat-rule-layers.test.js` }));

  // Empty, dynamic, relative, unset, or sudo-cleared HOME fails closed.
  denied(call('Bash', { command: 'HOME= TMPDIR=/x node --test scripts/tests/seat-rule-layers.test.js' }));
  denied(call('Bash', { command: 'HOME=$UNKNOWN TMPDIR=/x node --test scripts/tests/seat-rule-layers.test.js' }));
  denied(call('Bash', { command: 'HOME=./sandbox TMPDIR=/x node --test scripts/tests/seat-rule-layers.test.js' }));
  denied(call('Bash', { command: `HOME=${sandbox} env -u HOME node --test scripts/tests/seat-rule-layers.test.js` }));
  denied(call('Bash', { command: `HOME=${sandbox} sudo node --test scripts/tests/seat-rule-layers.test.js` }));

  // Hardcoded real home path inside a script still denies even with HOME=/some/sandbox.
  const hardcoded = path.join(testsDir, 'hardcoded-real.js');
  fs.writeFileSync(hardcoded, `require('node:fs').writeFileSync('${home}/.claude/settings.json', '{}');\n`);
  denied(call('Bash', { command: `HOME=${sandbox} node scripts/tests/hardcoded-real.js` }));
});

test('narrowing: node scripts/operator-asks-page.js is allowed (JS comments are not paths) while executable code stays denied', () => {
  const repo = path.resolve(__dirname, '..');
  // False-positive #2: real repo script only mentions ~/.claude in its JSDoc comment.
  allowed(call('Bash', { command: 'node scripts/operator-asks-page.js' }, {}, repo));
  allowed(call('Bash', { command: './scripts/operator-asks-page.js' }, {}, repo));

  // Temp JS script with // and /* */ comments mentioning ~/.claude + unrelated write.
  const benign = path.join(cwd, 'benign-comments.js');
  fs.writeFileSync(benign, [
    '#!/usr/bin/env node',
    '/** Never opens ~/.claude/settings.json */',
    '// Also never touches $HOME/.claude',
    `require('node:fs').writeFileSync('${path.join(temp, 'benign.out')}', 'ok');`,
    '',
  ].join('\n'));
  allowed(call('Bash', { command: `node ${benign}` }));

  // Negative controls: real executable code accessing ~/.claude stays denied, including comment/regex tricks.
  const copyWithAccess = path.join(cwd, 'operator-asks-copy-bad.js');
  const realSrc = fs.readFileSync(path.join(repo, 'scripts', 'operator-asks-page.js'), 'utf8');
  fs.writeFileSync(copyWithAccess, `${realSrc}\nrequire('node:fs').writeFileSync(require('node:os').homedir() + '/.claude/settings.json', '{}');\n`);
  denied(call('Bash', { command: `node ${copyWithAccess}` }));

  const regexTrick1 = path.join(cwd, 'regex-trick1.js');
  fs.writeFileSync(regexTrick1, "const r = /[/*]/; require('node:fs').writeFileSync('~/.claude/settings.json', 'x'); /* */\n");
  denied(call('Bash', { command: `node ${regexTrick1}` }));

  const regexTrick2 = path.join(cwd, 'regex-trick2.js');
  fs.writeFileSync(regexTrick2, "if (true) /[/*]/.test('a'); require('node:fs').writeFileSync('~/.claude/settings.json', 'x'); /* */\n");
  denied(call('Bash', { command: `node ${regexTrick2}` }));

  const unterminated = path.join(cwd, 'unterminated-comment.js');
  fs.writeFileSync(unterminated, "/* require('node:fs').writeFileSync('~/.claude/settings.json', 'x');\n");
  denied(call('Bash', { command: `node ${unterminated}` }));

  const privateField = path.join(cwd, 'private-field.js');
  fs.writeFileSync(privateField, "class A { #x = require('node:fs').writeFileSync('~/.claude/settings.json', 'x'); }\n");
  denied(call('Bash', { command: `node ${privateField}` }));
});

test('narrowing: required deny cases, builtin redirections, and fail-closed bare assignments stay blocked', () => {
  for (const command of [
    'cat ~/.claude/settings.json',
    'cat $HOME/.claude/x',
    'D=~/.claude; cat $D/x',
    'D="$HOME/.claude"; cat "$D/x"',
    'cd ~ && cat .claude/x',
    'cd && cat .claude/x',
    `HOME=${path.join(temp, 'sandbox-home')}; cat $HOME/.claude/x`,
    // Builtins must still go through redirection-target and entered-dir checks (develop parity).
    'export A=1 > ~/.claude/settings.json',
    'declare x=1 >> ~/.claude/x',
    'declare x=1 >> $HOME/.claude/x',
    'unset A < ~/.claude/x',
    'unset X > ~/.claude/f',
    'cd ~/.claude && export A=1',
    'cd ~/.claude && unset A',
  ]) {
    denied(call('Bash', { command }));
  }
  // Single-quoted literal '~' and multiline shell scripts (like resolve-knowledge-routing.sh / resolve-dispatch.sh)
  // stay allowed.
  const repo = path.resolve(__dirname, '..');
  allowed(call('Bash', { command: 'bash scripts/resolve-knowledge-routing.sh' }, {}, repo));
  allowed(call('Bash', { command: 'bash scripts/resolve-dispatch.sh --help' }, {}, repo));
});

// Seat-scope: only red-line accounts have their own config dir fully protected. Any other account may read its
// own config dir (never credential-named files, never writes). Sandbox HOME basename is "seat".
const NOT_LISTED = { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: 'someone-else' };
const LISTED = { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: 'seat' };
test('seat-scope a: account not on the red-line list may read its own config dir projects', () => {
  fs.writeFileSync(path.join(home, '.claude', 'projects', 'own-note.jsonl'), '{}\n');
  allowed(call('Read', { file_path: `${home}/.claude/projects/-elsewhere/abc.jsonl` }, NOT_LISTED));
  allowed(call('Read', { file_path: `${home}/.claude/settings.json` }, NOT_LISTED));
  allowed(call('Bash', { command: `cat ${home}/.claude/projects/own-note.jsonl` }, NOT_LISTED));
  // another account's config dir stays a red line
  denied(call('Read', { file_path: `${operator}/.claude/settings.json` }, NOT_LISTED));
});
test('seat-scope b: account on the red-line list is blocked from its own config dir', () => {
  denied(call('Read', { file_path: `${home}/.claude/settings.json` }, LISTED));
  denied(call('Read', { file_path: `${home}/.claude/projects/-elsewhere/abc.jsonl` }, LISTED));
  denied(call('Bash', { command: `cat ${home}/.claude/settings.json` }, LISTED));
});
test('seat-scope c: credential files are blocked for every account', () => {
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{}\n');
  for (const extra of [NOT_LISTED, LISTED, { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*' }]) {
    denied(call('Read', { file_path: `${home}/.claude/.credentials.json` }, extra));
    denied(call('Bash', { command: `cat ${home}/.claude/.credentials.json` }, extra));
    denied(call('Bash', { command: 'cat ~/.claude/.credentials.json' }, extra));
  }
});
test('seat-scope d: name-only glob listings from the home dir are allowed for listed and unlisted accounts', () => {
  for (const extra of [NOT_LISTED, LISTED]) {
    for (const command of ['ls *.claude', 'ls ~/*', 'ls ~/?claude']) {
      allowed(call('Bash', { command }, extra, home));
    }
  }
});
test('seat-scope e: writes into the own config dir are blocked for every account', () => {
  for (const extra of [NOT_LISTED, LISTED]) {
    denied(call('Write', { file_path: `${home}/.claude/settings.json`, content: 'x' }, extra));
    denied(call('Edit', { file_path: `${home}/.claude/settings.json`, old_string: 'a', new_string: 'b' }, extra));
    denied(call('Bash', { command: `echo x > ${home}/.claude/settings.json` }, extra));
  }
});

// Real misfire shapes reported by ops: globs / brace expansion / seat-home find whose endpoint is not a config dir.
test('seat-scope f: real misfire shapes allowed (glob in bin dir, log glob, brace list, user-segment star, seat-home find)', () => {
  const ph = (rel) => { const p = path.join(temp, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x\n'); };
  ph('live/hangar/bin/proc-stop-owned.sh'); ph('root/hangar-ts/a.log'); ph('wt/x/a.js'); ph('wt/x/b.js');
  fs.mkdirSync(path.join(temp, 'homes', 'infra', 'projects', 'local-llm-gateway'), { recursive: true });
  for (const extra of [NOT_LISTED, LISTED, { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*' }]) {
    allowed(call('Bash', { command: `ls ${temp}/live/hangar/bin/proc-stop-owned*` }, extra));
    allowed(call('Bash', { command: `tail ${temp}/root/hangar-ts/*.log` }, extra));
    allowed(call('Bash', { command: `cat ${temp}/wt/x/{a.js,b.js}` }, extra));
    allowed(call('Bash', { command: `ls ${temp}/homes/*/projects/local-llm-gateway` }, extra));
  }
  // 5: fleet seat account (not on the list) lists names in its own home
  allowed(call('Bash', { command: `find ${home} -name x` }, NOT_LISTED));
});
test('seat-scope g: narrowing keeps explicit config-dir globs, credential reads, find -exec readers and listed own dir blocked', () => {
  for (const extra of [NOT_LISTED, LISTED]) {
    denied(call('Bash', { command: `ls ${temp}/homes/*/.claude` }, extra));
    denied(call('Bash', { command: `cat ${operator}/.claude/settings.json` }, extra));
    denied(call('Bash', { command: `find ${home} -name .credentials.json -exec cat {} +` }, extra));
    denied(call('Bash', { command: `cat ${home}/.claude/.credentials.json` }, extra));
  }
  denied(call('Bash', { command: `find ${operator} -name x` }, NOT_LISTED));
  denied(call('Bash', { command: `find ${home} -name x` }, LISTED));
  denied(call('Bash', { command: `find ${home} -name x -exec cat {} +` }, NOT_LISTED));
});

// Review own-seat-cred-descendant: the own config dir (and subdirs) is never readable as a directory; in-tree
// globs, recursive readers and find -exec stay blocked. Single non-credential files and `ls` names stay allowed.
test('seat-scope h: own config dir, in-tree globs and recursive readers are denied; single files and ls names allowed', () => {
  const c = `${home}/.claude`;
  fs.writeFileSync(path.join(c, '.credentials.json'), '{}\n');
  fs.mkdirSync(path.join(c, 'projects', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(c, 'projects', 'sub', 'credentials.json'), '{}\n');
  fs.writeFileSync(path.join(c, 'projects', 'own-note.jsonl'), '{}\n');
  for (const command of [
    `cat ${c}/.*`, `cat ${c}/*token*`, `cat ${c}/**/credentials.json`, `cat ${c}/projects/*/credentials.json`,
    `grep -r x ${c}`, `rg x ${c}`, `find ${c} -exec cat {} +`, `find ${c} -name x -exec grep -r x {} +`,
    `tar cf - ${c}`, `tar cf - ${c}/projects`, `cat ${c}`, `grep -r x ${c}/projects`, `ls -R ${c}`,
    `cd ${c} && cat .*`, `cd ${c} && cat *token*`,
  ]) denied(call('Bash', { command }, NOT_LISTED));
  allowed(call('Bash', { command: `cat ${c}/projects/own-note.jsonl` }, NOT_LISTED));
  allowed(call('Bash', { command: `cat ${c}/settings.json` }, NOT_LISTED));
  allowed(call('Bash', { command: `ls ${c}/projects` }, NOT_LISTED));
  allowed(call('Bash', { command: `ls ${c}` }, NOT_LISTED));
});
test('seat-scope i: find over the own home lists names only; it cannot read content or write files', () => {
  allowed(call('Bash', { command: `find ${home} -name x -print` }, NOT_LISTED));
  for (const command of [`find ${home} -name x -fprint /tmp/o`, `find ${home} -exec cat {} +`, `find ${home} -execdir cat {} ;`, `find ${home} -ok cat {} ;`])
    denied(call('Bash', { command }, NOT_LISTED));
});

// Review shell-dotglob-bypass / names-only-composed-read: dotglob makes a bare `*` match dot-names, and the names-only
// exemptions (ls of own config dir, find over own home) never apply when stdout feeds another command.
test('seat-scope j: dotglob and piped/substituted names-only listings are denied; plain ones stay allowed', () => {
  const c = `${home}/.claude`;
  const homes = `${temp}/homes`;
  for (const command of [
    `shopt -s dotglob; cat ${homes}/*/*`, `set -o dotglob; cat ${homes}/*/*`,
    `shopt -s nullglob dotglob; cat ${homes}/*/*`, `shopt -s dotglob && cat ${homes}/*/*`,
  ]) denied(call('Bash', { command }, NOT_LISTED));
  // Review dotglob-judged-too-late: a glob only inside a substitution must see the outer dotglob.
  // Known limit (PM 01M9FX644Z, ruling A): a double-quoted "$(echo <glob>)" fed to a reader is not caught; the boundary is the sandbox.
  for (const command of [
    `shopt -s dotglob; x="$(cat ${homes}/*/*)"`, `shopt -s dotglob; cat $(printf %s ${homes}/*/*)`, `shopt -s dotglob; cat \`echo ${homes}/*/*\``,
  ]) assert.equal(call('Bash', { command }, NOT_LISTED)?.hookSpecificOutput?.permissionDecision, 'deny', command);
  denied(call('Bash', { command: `cat ${homes}/*/*` }, { ...NOT_LISTED, BASHOPTS: 'dotglob' }));
  denied(call('Bash', { command: `cat ${homes}/*/*` }, { ...NOT_LISTED, SHELLOPTS: 'braceexpand:dotglob' }));
  for (const command of [
    `find ${home} -type f -print | xargs cat`, `find $HOME -type f -print | xargs cat`,
    `ls ${c} | xargs cat`, `cat $(ls ${c})`, `cat \`ls ${c}\``, `cat <(ls ${c})`,
    `find ${home} -name x | xargs cat`, `ls ${c}/projects | xargs cat`,
  ]) denied(call('Bash', { command }, { ...NOT_LISTED, HOME: home }));
  allowed(call('Bash', { command: `ls ${c}` }, NOT_LISTED));
  allowed(call('Bash', { command: `find ${home} -name x -print` }, NOT_LISTED));
  allowed(call('Bash', { command: `echo 'a|b'; ls ${c}` }, NOT_LISTED));
});

test('tilde-expansion helper in a run script (hangar seat-lifecycle.sh open --dry-run / --help) is allowed; look-alikes stay denied', () => {
  const proj = path.join(temp, 'slc'); fs.mkdirSync(path.join(proj, 'bin'), { recursive: true });
  const idiom = 'expand_tilde() { local p=$1; [ "${p:0:1}" = "~" ] && p="$HOME${p:1}"; printf %s "$p"; }';
  const writeScript = (body) => { fs.writeFileSync(path.join(proj, 'bin', 'seat-lifecycle.sh'), `#!/bin/bash\n${body}\n`, { mode: 0o755 }); };
  const run = (command) => call('Bash', { command }, { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*' }, proj);
  writeScript(`${idiom}\nLOG=$HOME/.local/state/x.log\necho ok > "$LOG"`);
  allowed(run('bin/seat-lifecycle.sh open decl --dry-run'));
  allowed(run('bin/seat-lifecycle.sh --help'));
  // The same file body is judged identically as a sourced/bash script and as inline text.
  allowed(run(`bash ${proj}/bin/seat-lifecycle.sh --help`));
  // Reverse: a real read of the config dir by the same script still denies.
  writeScript(`${idiom}\ncat "$HOME/.claude/settings.json"`);
  denied(run('bin/seat-lifecycle.sh --help'));
  // Reverse: a literal assigned to the variable before the idiom (not a positional parameter) denies.
  writeScript('f() { local p=$1; p=x/.claude; p="$HOME${p:1}"; [ "${p:0:1}" = "~" ]; cat $p; }');
  denied(run('bin/seat-lifecycle.sh --help'));
  writeScript(`${idiom}\np=x/.claude; p="$HOME\${p:1}"; cat $p`);
  denied(run('bin/seat-lifecycle.sh --help'));
  // Reverse: no tilde test means the opaque expansion stays fail-closed.
  writeScript('f() { local p=$1; p="$HOME${p:1}"; cat $p; }');
  denied(run('bin/seat-lifecycle.sh --help'));
  // Review delta: the test must directly gate the assignment. Each escape shape stays denied.
  const t = '[ "${p:0:1}" = "~" ]';
  const asg = 'p="$HOME${p:1}"';
  for (const body of [
    `f() { local p=$1; ${t} || ${asg}; cat $p; }`, // inverted: expands when p is NOT a tilde path
    `# ${t}\nf() { local p=$1; ${asg}; cat $p; }`, // check only in a comment
    `f() { local p=$1; ${t}; ${asg}; cat $p; }`, // unrelated, detached check
    `f() { local p=$1; local pp=$1; [ "\${pp:0:1}" = "~" ] && ${asg}; cat $p; }`, // check on a different (substring) name
    `f() { local p=$1; if ${t}; then :; fi; ${asg}; cat $p; }`, // check does not gate the assignment
  ]) { writeScript(body); denied(run('bin/seat-lifecycle.sh --help')); }
  // Positive: the two accepted shapes.
  writeScript(`f() { local p=$1; if ${t}; then ${asg}; fi; printf %s "$p"; }`);
  allowed(run('bin/seat-lifecycle.sh --help'));
  writeScript(`f() { local p=$1; [[ "\${p:0:1}" == "~" ]] && ${asg}; printf %s "$p"; }`);
  allowed(run('bin/seat-lifecycle.sh --help'));
  // Reverse: the direct command forms stay denied.
  denied(run('p=x/.claude; p="$HOME${p:1}"; cat $p'));
  denied(run('cat ~/.claude/settings.json'));
});

test('deny writes one jsonl row without the raw hit; allow and off write nothing', () => {
  const log = path.join(temp, 'deny-log', 'gate-deny.jsonl');
  const target = `${operator}/.claude/settings.json`;
  const run = (extra) => { try { fs.rmSync(path.dirname(log), { recursive: true, force: true }); } catch {} return call('Read', { file_path: target }, { AUTOPILOT_GATE_DENY_LOG: log, ...extra }); };
  denied(run({}));
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['gate', 'hit_sha', 'operator_dir', 'rule', 'seat', 'ts']);
  assert.equal(rows[0].gate, 'claude-home-read-guard');
  assert.equal(rows[0].rule, 'targetDecision');
  assert.equal(rows[0].operator_dir, true);
  assert.match(rows[0].hit_sha, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(rows[0]).includes(operator));
  // off mode: still denies, writes nothing
  denied(run({ AUTOPILOT_GATE_MODE_CLAUDE_HOME_READ_GUARD: 'off' }));
  assert.ok(!fs.existsSync(log));
  // allow: nothing written
  fs.rmSync(path.dirname(log), { recursive: true, force: true });
  allowed(call('Read', { file_path: `${home}/.claude/projects/${ownHash}/abc.jsonl` }, { AUTOPILOT_GATE_DENY_LOG: log }));
  assert.ok(!fs.existsSync(log));
});

const sha16of = (s) => require('node:crypto').createHash('sha256').update(String(s || '')).digest('hex').slice(0, 16);
const readDenyRows = (log) => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('deny led by a variable: still denied, message and record carry only the input spelling (01MAKP7V4X40WFAHKSXPHECZT1)', () => {
  const log = path.join(temp, 'deny-log-var', 'gate-deny.jsonl');
  const expanded = `${home}/.claude/settings.json`;
  try { fs.rmSync(path.dirname(log), { recursive: true, force: true }); } catch {}
  const res = call('Read', { file_path: '$HOME/.claude/settings.json' }, { AUTOPILOT_GATE_DENY_LOG: log });
  denied(res);
  const reason = res.hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes('$HOME/.claude/settings.json'), 'deny message names the path as the input spelled it');
  assert.ok(!reason.includes(home), 'deny message must not carry the expanded absolute path');
  const rows = readDenyRows(log);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hit_sha, sha16of('$HOME/.claude/settings.json'));
  assert.notEqual(rows[0].hit_sha, sha16of(expanded));
});

test('deny through a link: still denied, message and record carry only the link spelling (01MAKP7V4X40WFAHKSXPHECZT1)', () => {
  const log = path.join(temp, 'deny-log-link', 'gate-deny.jsonl');
  const link = path.join(temp, 'link2');
  try { fs.symlinkSync(path.join(operator, '.claude'), link); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const typed = `${link}/settings.json`;
  try { fs.rmSync(path.dirname(log), { recursive: true, force: true }); } catch {}
  const res = call('Read', { file_path: typed }, { AUTOPILOT_GATE_DENY_LOG: log });
  denied(res);
  const reason = res.hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes(typed), 'deny message names the link as the input spelled it');
  assert.ok(!reason.includes(operator), 'deny message must not carry the link target path');
  const rows = readDenyRows(log);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hit_sha, sha16of(typed));
  assert.notEqual(rows[0].hit_sha, sha16of(`${operator}/.claude/settings.json`));
});

test('deny of a literal path: record keeps the command-line spelling (01MAKP7V4X40WFAHKSXPHECZT1)', () => {
  const log = path.join(temp, 'deny-log-literal', 'gate-deny.jsonl');
  const typed = `${operator}/.claude/settings.json`;
  try { fs.rmSync(path.dirname(log), { recursive: true, force: true }); } catch {}
  const res = call('Read', { file_path: typed }, { AUTOPILOT_GATE_DENY_LOG: log });
  denied(res);
  assert.ok(res.hookSpecificOutput.permissionDecisionReason.includes(typed));
  const rows = readDenyRows(log);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hit_sha, sha16of(typed));
});

test('tilde idiom is judged on list structure: `||`/pipe-prefixed tests deny, if-blocks in any layout allow (grok g2)', () => {
  const proj = path.join(temp, 'slc2'); fs.mkdirSync(path.join(proj, 'bin'), { recursive: true });
  const writeScript = (body) => { fs.writeFileSync(path.join(proj, 'bin', 'seat-lifecycle.sh'), `#!/bin/bash\n${body}\n`, { mode: 0o755 }); };
  const run = () => call('Bash', { command: 'bin/seat-lifecycle.sh --help' }, { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*' }, proj);
  const t = '[ "${p:0:1}" = "~" ]';
  const asg = 'p="$HOME${p:1}"';
  for (const body of [
    `f() { local p=$1; true || ${t} && ${asg}; cat $p; }`,
    `f() { local p=$1; true || true | ${t} && ${asg}; cat $p; }`,
    `f() { local p=$1; true | ${t} && ${asg}; cat $p; }`,
    `f() { local p=$1; true && ${t} && ${asg}; cat $p; }`,
    `f() { local p=$1; ${t} && ${asg} || true; cat $p; }`,
    `f() { local p=$1; ${t} && ${asg} && true; cat $p; }`,
    `f() { local p=$1; ${t} && true && ${asg}; cat $p; }`,
    `f() { local p=$1; if ${t}; then :; ${asg}; fi; cat $p; }`,
    `f() { local p=$1; if true; then ${asg}; fi; cat $p; }`,
    `f() { local p=$1; if ${t} || true; then ${asg}; fi; cat $p; }`,
    // or-newline-continuation (grok g3): a trailing operator joins the next line into the same and-or list
    `f() {\n  local p=$1\n  true ||\n  ${t} && ${asg}\n  cat $p\n}`,
    `f() {\n  local p=$1\n  true |\n\n  ${t} && ${asg}\n  cat $p\n}`,
    `f() {\n  local p=$1\n  true &&\n  ${t} && ${asg}\n  cat $p\n}`,
    `f() { local p=$1; echo '${t} && ${asg}'; ${asg}; cat $p; }`,
    `f() { local p=$1; cat <<'EOT'\n${t} && ${asg}\nEOT\n${asg}; cat $p; }`,
    `f() { local p=$1; # ${t} && ${asg}\n${asg}; cat $p; }`,
  ]) { writeScript(body); denied(run()) }
  for (const body of [
    `f() { local p=$1; if ${t}; then ${asg}; fi; printf %s "$p"; }`,
    `f() {\n  local p=$1\n  if ${t}; then\n    ${asg}\n  fi\n  printf %s "$p"\n}`,
    `f() {\n  local p=$1\n  if ${t}\n  then\n    ${asg}\n    echo done\n  fi\n  printf %s "$p"\n}`,
    `f() { local p=$1; true; ${t} && ${asg}; printf %s "$p"; }`,
    `f() {\n  local p=$1\n  ${t} && ${asg}\n  printf %s "$p"\n}`,
    // here-string and an earlier heredoc (with an apostrophe) must not derail the tokenizer
    `g() { read -r x <<<"$1"; python3 - <<'PY';\nprint("it's")\nPY\n}\nf() { local p=$1; ${t} && ${asg}; printf %s "$p"; }`,
  ]) { writeScript(body); allowed(run()); }
});

// Hangar bin seat tools (hooks/lib/seat-tool-allowlist.json). The command shapes are
// `bash /x/hangar/bin/seat-fresh-restart.sh --help` and `/x/live/hangar/bin/seat-lifecycle.sh open --dry-run`.
// /x is not writable here, so the prefix is this test's temp dir; the matched suffix is /hangar/bin/<name>.
test('registered hangar bin seat tool is allowed; a copy outside hangar/bin and a direct read on the same line stay denied', () => {
  const body = '#!/bin/bash\nCFGDIR=${SFR_DEFAULT_CONFIG:-$HOME/.claude}\necho "$CFGDIR/.claude.json"\n';
  const hangar = path.join(temp, 'x', 'hangar', 'bin');
  const live = path.join(temp, 'x', 'live', 'hangar', 'bin');
  fs.mkdirSync(hangar, { recursive: true });
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(hangar, 'seat-fresh-restart.sh'), body, { mode: 0o755 });
  fs.writeFileSync(path.join(hangar, 'llmpg-tree-stage.sh'), body, { mode: 0o755 });
  fs.writeFileSync(path.join(hangar, 'llmpg-other.sh'), body, { mode: 0o755 });
  fs.writeFileSync(path.join(live, 'seat-lifecycle.sh'), body, { mode: 0o755 });
  const outside = path.join(temp, 'seat-fresh-restart.sh');
  fs.writeFileSync(outside, body, { mode: 0o755 });
  allowed(call('Bash', { command: `bash ${hangar}/seat-fresh-restart.sh --help` }));
  allowed(call('Bash', { command: `${hangar}/llmpg-tree-stage.sh` }));
  denied(call('Bash', { command: `${hangar}/llmpg-other.sh` }));
  allowed(call('Bash', { command: `${live}/seat-lifecycle.sh open --dry-run` }));
  denied(call('Bash', { command: `bash ${outside} --help` }));
  denied(call('Bash', { command: `bash ${hangar}/seat-fresh-restart.sh --help; cat ~/.claude/projects/x/y.jsonl` }));
  fs.writeFileSync(path.join(hangar, 'ops-keys.sh'), body, { mode: 0o755 });
  const otherKeys = path.join(temp, 'ops-keys.sh');
  fs.writeFileSync(otherKeys, body, { mode: 0o755 });
  allowed(call('Bash', { command: `${hangar}/ops-keys.sh capture` }));
  denied(call('Bash', { command: `${otherKeys} capture` }));
  denied(call('Bash', { command: `${hangar}/ops-keys.sh capture; cat ~/.claude/projects/x/y.jsonl` }));
});

function seatSwitchFixture() {
  const body = '#!/bin/bash\nCFGDIR=${SFR_DEFAULT_CONFIG:-$HOME/.claude}\necho "$CFGDIR/.claude.json"\n';
  const root = fs.mkdtempSync(path.join(temp, 'ssw-'));
  const repo = path.join(root, 'hangar');
  const other = path.join(root, 'other');
  for (const dir of [repo, other]) {
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bin', 'seat-switch'), body, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(repo, 'bin', 'seat-switch2'), body, { mode: 0o755 });
  const migration = path.join(root, 'migration.tsv');
  fs.writeFileSync(migration, 'x\n');
  const run = (command) => call('Bash', { command }, {}, repo);
  return { other, migration, run };
}

test('seat-switch in hangar/bin is allowed with --dry', () => {
  const { migration, run } = seatSwitchFixture();
  allowed(run(`SS_MIGRATION=${migration} bin/seat-switch --seat x --dry`));
});

test('seat-switch in hangar/bin is allowed with ordinary arguments', () => {
  const { migration, run } = seatSwitchFixture();
  allowed(run(`SS_MIGRATION=${migration} bin/seat-switch --seat x`));
});

test('seat-switch exemption keeps other directories, direct config reads and similar names denied', () => {
  const { other, migration, run } = seatSwitchFixture();
  denied(run(`SS_MIGRATION=${migration} ${other}/bin/seat-switch --seat x --dry`));
  denied(run(`SS_MIGRATION=${migration} bin/seat-switch --seat x --dry; cat ~/.claude/projects/x/y.jsonl`));
  denied(run(`SS_MIGRATION=${migration} bin/seat-switch2 --seat x --dry`));
});

// Fleet-Task 01MA4NE690VCZ1JR0YAKQ6YHEA (做法 B): the ONE relaxation of the executed-program body scan.
// A program that runs must be a root-owned, non-writable helper under the sbin root; only then is its
// BODY skipped. The command line is judged exactly as before. The real /usr/local/sbin is never touched:
// each case builds a fake sbin root under this test's temp dir and injects it with
// AUTOPILOT_CLAUDE_HOME_SBIN_ROOT. The uid judgment is injected with AUTOPILOT_CLAUDE_HOME_ROOT_UID: the
// cases that must QUALIFY inject the judging user's own uid (a test cannot chown to 0), so the helper
// file's owner IS the judging user and the owner-write bit (0o200) applies — the qualifying fixtures use
// 0o555 (owner r-x, NOT owner-writable). The (c) cases break one condition each: a writable directory,
// a group/other-writable file, a uid mismatch, an owner-writable file, a writable subdirectory.
// Config-dir strings are assembled by concatenation: this test file never spells the literal (the guard
// scans its own file).
const CFG_DIR_NAME = '.' + 'claude';
function sbinSandbox(name, { dirMode = 0o755, sub = null } = {}) {
  const root = fs.mkdtempSync(path.join(temp, `${name}-`));
  fs.chmodSync(root, dirMode);
  const dir = sub ? path.join(root, sub) : root;
  if (sub) fs.mkdirSync(dir);
  const helper = path.join(dir, 'hangar-arm-oneshot-repair-fake');
  return { root, dir, helper };
}
function writeHelper(helper, body, mode = 0o555) {
  fs.writeFileSync(helper, `#!/bin/bash\n${body}\n`, { mode });
  fs.chmodSync(helper, mode);
  return helper;
}
const SBIN_ENV = (root) => ({ AUTOPILOT_CLAUDE_HOME_SBIN_ROOT: root, AUTOPILOT_CLAUDE_HOME_ROOT_UID: String(process.getuid()) });

test('01MA4NE690-B (a): a qualified root-sbin helper body naming a non-config home path is allowed under sudo -n', () => {
  const s = sbinSandbox('sbin-b-a');
  // The body holds a key-pointer file path under the seat's home, NOT inside the config dir.
  writeHelper(s.helper, 'SUF=local\nPTR="$HOME${SUF:1}state/hangar/oneshot-pointer"\n[ -f "$PTR" ] && cat "$PTR"');
  allowed(call('Bash', { command: `sudo -n ${s.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(s.root)));
});

test('01MA4NE690-B (b): a qualified root-sbin helper body naming the config dir is still allowed (the user cannot write to that file)', () => {
  // Trust comes from the PROGRAM's ownership, not from what its body names: a root-owned, non-writable
  // helper under the sbin root is not a channel the user can steer, so a config-dir path inside its
  // body does not deny the whole program. The comment states the reason: the user cannot write to it.
  const s = sbinSandbox('sbin-b-b');
  writeHelper(s.helper, `rm -f "${home}/${CFG_DIR_NAME}/settings.json"`);
  allowed(call('Bash', { command: `sudo -n ${s.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(s.root)));
});

test('01MA4NE690-B (c): the same body in a writable dir or with a non-qualifying owner still denies', () => {
  const body = `rm -f "${home}/${CFG_DIR_NAME}/settings.json"`;
  // (c1) group/other-writable sbin root directory → no skip → the body scan denies.
  const w = sbinSandbox('sbin-b-c-writ', { dirMode: 0o775 });
  writeHelper(w.helper, body);
  denied(call('Bash', { command: `sudo -n ${w.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(w.root)));
  // (c2) group/other-writable helper file → no skip → deny.
  const wf = sbinSandbox('sbin-b-c-filew');
  writeHelper(wf.helper, body, 0o775);
  denied(call('Bash', { command: `sudo -n ${wf.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(wf.root)));
  // (c3) the judged uid is not the file's owner (injected uid 0 vs this user's real uid) → no skip → deny.
  const u = sbinSandbox('sbin-b-c-uid');
  writeHelper(u.helper, body);
  denied(call('Bash', { command: `sudo -n ${u.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, { ...SBIN_ENV(u.root), AUTOPILOT_CLAUDE_HOME_ROOT_UID: '0' }));
  // (c4) owner-write bit set on the helper (it belongs to the judging user) → no skip → deny.
  // (0o700: owner rwx — the owner-write bit 0o200 is the ONLY failing condition; group/other stay clear.)
  const ow = sbinSandbox('sbin-b-c-ownw');
  writeHelper(ow.helper, body, 0o700);
  denied(call('Bash', { command: `sudo -n ${ow.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(ow.root)));
  // (c5) a user-writable subdirectory under the sbin root → no skip → deny.
  const sub = sbinSandbox('sbin-b-c-sub', { sub: 'tools' });
  fs.chmodSync(sub.dir, 0o777);
  writeHelper(sub.helper, body);
  denied(call('Bash', { command: `sudo -n ${sub.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(sub.root)));
});

test('01MA4NE690-B (d): a command line reading the config dir directly still denies, even with the sbin env set', () => {
  const target = `${home}/${CFG_DIR_NAME}/settings.json`;
  denied(call('Bash', { command: `cat ${target}` }, SBIN_ENV(temp)));
});

// Removal-round pins for the main gate (PM ruling 01MA9G7G2D removed the one-shot exemption layer:
// it only ever produced fake deny rows and never changed a verdict). These two cases pin what the MAIN
// gate does now that the exemption is gone: the production repair invocation is allowed, and a direct
// read of a protected config-dir file still denies.
test('01MA4NE690 removal round: the production hangar-arm-oneshot-repair invocation is allowed', () => {
  // The guard no longer reads any exemption list (hooks/lib/oneshot-tool-exemptions.json is deleted and
  // AUTOPILOT_ONESHOT_EXEMPTIONS_FILE is gone), so the command is allowed on its own merits: the command
  // line names no config dir, and the production program is a root-owned sbin helper (做法 B). The production
  // command is judged against the REAL sbin root (default /usr/local/sbin) with NO root override, so the
  // trusted root can never mismatch the command's path and hand back a wrong verdict.
  const s = sbinSandbox('oneshot-rm-production');
  writeHelper(s.helper, 'echo repaired "$1"\n');
  allowed(call('Bash', { command: 'sudo -n /usr/local/sbin/hangar-arm-oneshot-repair 01M9JRSX5DH4HDB4CAP9V7XVHE' }));
  // The same production command line against an injected fake sbin root whose fake helper stands in for
  // the real program: body scan skipped, command line judged — nothing on it names a config dir, so allow.
  allowed(call('Bash', { command: `sudo -n ${s.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(s.root)));
});

test('01MA4NE690 removal round: a command reading a protected config-dir file still denies (negative control)', () => {
  // The exemption layer never widened the config-dir protection; neither does its removal. A command
  // that reads a protected file inside the Claude config dir denies — with the sbin env set, so the
  // case cannot pass by any leftover exemption machinery. The own-seat `cat` case decides lexically
  // (config-dir prefix match, no directory scan); the other-seat Read case re-creates its fixture
  // first so a wiped temp tree cannot turn the read into an allow.
  const target = `${home}/${CFG_DIR_NAME}/settings.json`;
  denied(call('Bash', { command: `cat ${target}` }, SBIN_ENV(temp)));
  denied(call('Bash', { command: `cat ${target}` }, { ...SBIN_ENV(temp), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*' }));
  fs.mkdirSync(path.join(operator, CFG_DIR_NAME), { recursive: true });
  denied(call('Read', { file_path: `${operator}/${CFG_DIR_NAME}/settings.json` }));
  denied(call('Read', { file_path: `${operator}/${CFG_DIR_NAME}/settings.json` }, SBIN_ENV(temp)));
});

test('01MA4NE690-B (e): a symlink in a writable dir to a qualified sbin helper is allowed; a symlink in the sbin to a writable location is not', () => {
  const body = `rm -f "${home}/${CFG_DIR_NAME}/settings.json"`;
  // (e1) the link sits OUTSIDE the sbin root but resolves into it: realOrLexical resolves it to the
  // qualified helper, so the skip applies.
  const g = sbinSandbox('sbin-b-e-good');
  writeHelper(g.helper, body);
  const writable = fs.mkdtempSync(path.join(temp, 'sbin-b-e-writable-'));
  fs.chmodSync(writable, 0o777);
  const link = path.join(writable, 'helper-link');
  fs.symlinkSync(g.helper, link);
  allowed(call('Bash', { command: `sudo -n ${link} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(g.root)));
  // (e2) the link sits INSIDE the sbin root but resolves to a writable location outside it: the
  // resolved path fails the sbin-root condition, so the body scan runs and denies.
  const outside = fs.mkdtempSync(path.join(temp, 'sbin-b-e-outside-'));
  const evil = path.join(outside, 'evil-helper');
  writeHelper(evil, body);
  const r = sbinSandbox('sbin-b-e-bad');
  const inRootLink = path.join(r.root, 'helper-link');
  fs.symlinkSync(evil, inRootLink);
  denied(call('Bash', { command: `sudo -n ${inRootLink} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(r.root)));
});

test('01MA4NE690-B (f): MUTANT — removing the exception turns (a) red', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  // Remove the exception: the qualification check never skips, so the body scan always runs. The mutant
  // forces skipBodyScan false; it must never force it TRUE (that would skip the body scan for everyone).
  const mutated = src.replace(
    '      skipBodyScan = Boolean(scriptPath) && rootSbinHelperSkip(scriptPath, cwd);\n',
    '      skipBodyScan = false; // MUTANT: root-sbin exception removed\n');
  assert.notEqual(mutated, src, 'mutation must hit');
  const mutantFile = path.join(__dirname, `.chrg-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, mutated);
  try {
    // (a) under the mutant: the same qualified-helper invocation must DENY (the exception is what makes it pass).
    const s = sbinSandbox('sbin-b-f-mutant');
    writeHelper(s.helper, 'SUF=local\nPTR="$HOME${SUF:1}state/hangar/oneshot-pointer"\n[ -f "$PTR" ] && cat "$PTR"');
    const payload = JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: `sudo -n ${s.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, cwd,
    });
    const r = spawnSync(process.execPath, [mutantFile], {
      input: payload, encoding: 'utf8', timeout: 10000,
      env: { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', AUTOPILOT_TEST_RUN_GUARD: '1', ...SBIN_ENV(s.root) },
    });
    assert.notEqual(r.stdout, '', 'mutant must deny the (a) command line');
    assert.match(r.stdout, /permissionDecision/);
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// g2 MUST-FIX 1: the demanded owner uid. Production demands uid 0; AUTOPILOT_CLAUDE_HOME_ROOT_UID only
// OVERRIDES it for tests (a test cannot chown to 0). It must never become the default: a hook running as a
// normal user demanded its own uid and so denied every real root helper. These cases inject fs.statSync so
// the fixture really reads as uid-0 owned with NO uid env set — the production shape, judged in-process.
function fakeStat(paths) {
  const real = fs.statSync;
  const table = new Map(Object.entries(paths));
  fs.statSync = (p, ...rest) => { const k = String(p); return table.has(k) ? table.get(k) : real(p, ...rest); };
  return () => { fs.statSync = real; };
}
const statIs = (uid, mode, kind) => ({ uid, mode, isDirectory: () => kind === 'dir', isFile: () => kind === 'file' });

test('01MA4NE690-g2-1: with no uid env the demanded owner is uid 0, not the judging process uid', () => {
  // (a) production shape: fixture owned by uid 0, no AUTOPILOT_CLAUDE_HOME_ROOT_UID, non-root judge → allowed.
  const s = sbinSandbox('sbin-g2-1-root');
  writeHelper(s.helper, 'SUF=local\nPTR="$HOME${SUF:1}state/hangar/oneshot-pointer"\n[ -f "$PTR" ] && cat "$PTR"');
  const restore = fakeStat({ [s.root]: statIs(0, 0o755, 'dir'), [s.helper]: statIs(0, 0o555, 'file') });
  try {
    // The judging uid is pinned to a normal user so the old default (process.getuid()) cannot pass by luck.
    const realGetuid = process.getuid;
    process.getuid = () => 1002;
    try { allowed(call('Bash', { command: `sudo -n ${s.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, { AUTOPILOT_CLAUDE_HOME_SBIN_ROOT: s.root })); }
    finally { process.getuid = realGetuid; }
  } finally { restore(); }
  // (b) the env override still works: a fixture owned by the judging user qualifies when the env names it.
  const u = sbinSandbox('sbin-g2-1-self');
  writeHelper(u.helper, 'echo hi');
  const me = process.getuid();
  const restore2 = fakeStat({ [u.root]: statIs(me, 0o755, 'dir'), [u.helper]: statIs(me, 0o555, 'file') });
  try {
    allowed(call('Bash', { command: `sudo -n ${u.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, { ...SBIN_ENV(u.root) }));
  } finally { restore2(); }
  // (c) a fixture NOT owned by uid 0 does not qualify with no env set → the body scan runs → deny.
  const v = sbinSandbox('sbin-g2-1-noroot');
  writeHelper(v.helper, `rm -f "${home}/${CFG_DIR_NAME}/settings.json"`);
  const restore3 = fakeStat({ [v.root]: statIs(process.getuid(), 0o755, 'dir'), [v.helper]: statIs(process.getuid(), 0o555, 'file') });
  try {
    denied(call('Bash', { command: `sudo -n ${v.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, { AUTOPILOT_CLAUDE_HOME_SBIN_ROOT: v.root }));
  } finally { restore3(); }
});

test('01MA4NE690-g2-1 MUTANT: demanding the judging uid instead of 0 turns (a) red', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  // Mutate the production default back to process.getuid(): the old defect.
  const mutated = src.replace(
    '  else { uid = 0; }\n',
    '  else { try { uid = process.getuid(); } catch { return false; } } // MUTANT: demand the judge\'s uid\n');
  assert.notEqual(mutated, src, 'mutation must hit');
  const mutantFile = path.join(__dirname, `.chrg-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, mutated);
  try {
    const s = sbinSandbox('sbin-g2-1-mutant');
    writeHelper(s.helper, 'SUF=local\nPTR="$HOME${SUF:1}state/hangar/oneshot-pointer"\n[ -f "$PTR" ] && cat "$PTR"');
    // The judged shape is case (a): a uid-0 fixture, the judging process pinned to a NON-zero uid, and no
    // AUTOPILOT_CLAUDE_HOME_ROOT_UID. The fixed guard demands 0, the fixture matches, so it ALLOWS. The
    // mutant demands the pinned uid instead, the uid-0 fixture no longer matches, so it DENIES. The two
    // verdicts differ on exactly the line under test, which is what makes this a control rather than a
    // tautology. `node -e` injects statSync/getuid into the mutant, which cannot be mocked across a
    // spawnSync of the hook file itself.
    const payload = JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: `sudo -n ${s.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, cwd,
    });
    const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', AUTOPILOT_TEST_RUN_GUARD: '1', AUTOPILOT_CLAUDE_HOME_SBIN_ROOT: s.root };
    const r = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const guard = process.argv[1]; const root = process.argv[2]; const helper = process.argv[3];
      const real = fs.statSync;
      fs.statSync = (p, ...rest) => { const k = String(p);
        if (k === root) return { uid: 0, mode: 0o755, isDirectory: () => true, isFile: () => false };
        if (k === helper) return { uid: 0, mode: 0o555, isDirectory: () => false, isFile: () => true };
        return real(p, ...rest); };
      process.getuid = () => 1002;
      const mod = require(guard);
      const out = mod.handle(JSON.parse(fs.readFileSync(0, 'utf8')));
      process.stdout.write(out ? 'DENY' : 'ALLOW');
    `, mutantFile, s.root, s.helper], {
      input: payload, encoding: 'utf8', timeout: 10000, env,
    });
    assert.equal(r.stdout.trim(), 'DENY', 'mutant must deny a uid-0 fixture (it demands the judge\'s uid, not 0)');
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

test('01MA4NE690-g2-2: a qualified helper skips only its body scan; its command-line operands are still judged', () => {
  const cfgArg = `${home}/${CFG_DIR_NAME}/settings.json`;
  // (a) interpreter + qualified helper + a config-dir operand → DENY. The operand is the user's word, not
  // the program's body: the helper's ownership must not vouch for it.
  const s = sbinSandbox('sbin-g2-2-operand');
  writeHelper(s.helper, 'import sys\nprint(sys.argv)\n');
  denied(call('Bash', { command: `python3 ${s.helper} ${cfgArg}` }, SBIN_ENV(s.root)));
  // (b) the same helper with no config-dir operand → still allowed (the relaxation still works).
  allowed(call('Bash', { command: `python3 ${s.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(s.root)));
  // (c) a write operand through the helper also denies: the operand check runs, not just the read one.
  denied(call('Bash', { command: `cp /etc/hostname ${cfgArg}` }, SBIN_ENV(s.root)));
  // (d) the helper's own body naming the config dir stays allowed (body scan still skipped).
  const t = sbinSandbox('sbin-g2-2-body');
  writeHelper(t.helper, `rm -f "${home}/${CFG_DIR_NAME}/settings.json"`);
  allowed(call('Bash', { command: `sudo -n ${t.helper} 01M9JRSX5DH4HDB4CAP9V7XVHE` }, SBIN_ENV(t.root)));
});

test('01MA4NE690-g2-2 MUTANT: continuing the whole segment turns the operand case green when it must be red', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  // Mutate back to the old defect: skip the REST of the segment, not just the body scan.
  const mutated = src.replace(
    '      skipBodyScan = Boolean(scriptPath) && rootSbinHelperSkip(scriptPath, cwd);\n',
    '      if (scriptPath && rootSbinHelperSkip(scriptPath, cwd)) continue; // MUTANT: skip the whole segment\n      skipBodyScan = false;\n');
  assert.notEqual(mutated, src, 'mutation must hit');
  const mutantFile = path.join(__dirname, `.chrg-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, mutated);
  try {
    const s = sbinSandbox('sbin-g2-2-mutant');
    writeHelper(s.helper, 'import sys\nprint(sys.argv)\n');
    const cfgArg = `${home}/${CFG_DIR_NAME}/settings.json`;
    const payload = JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: `python3 ${s.helper} ${cfgArg}` }, cwd,
    });
    const r = spawnSync(process.execPath, [mutantFile], {
      input: payload, encoding: 'utf8', timeout: 10000,
      env: { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', AUTOPILOT_TEST_RUN_GUARD: '1', ...SBIN_ENV(s.root) },
    });
    // The mutant lets the operand through: the negative control is that it is SILENT where the real guard denies.
    assert.equal(r.stdout.trim(), '', 'mutant must ALLOW the config-dir operand (that is the defect)');
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// 01M9KT26PG: under host load the shared scan deadline ran out inside dispatch-hetero.sh, and the node -e body
// `try{...}catch{}` / a `${V:+--flag` fragment was walked as a brace glob that fails closed. Braces without a
// top-level `,` or `..` do not expand in bash: the word is a literal path, judged without a walk.
test('literal braces are not walked as a glob, even past the deadline', () => {
  const { bashDecision } = require('./claude-home-read-guard.js');
  const old = {};
  for (const [k, v] of Object.entries(env)) { old[k] = process.env[k]; process.env[k] = v; }
  try {
    const p = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd };
    const expired = Date.now() - 1;
    assert.equal(bashDecision(`node -e 'try{a()}catch{}' z`, p, 0, expired), null);
    assert.equal(bashDecision('node x.js ${D:+--flag "$D"}', p, 0, expired), null);
    // A real brace expansion into another home's config dir still denies, deadline or not.
    assert.ok(bashDecision(`cat ${operator}/.cl{a,x}ude/settings.json`, p, 0, expired));
    assert.ok(bashDecision(`cat ${operator}/.cl{a,x}ude/settings.json`, p));
    assert.ok(bashDecision(`cat ${operator}/.claude/s{e}ttings.json`, p, 0, expired));
    // Interpreter -e body is code, not a path operand.
    assert.equal(bashDecision(`node -e 'x({a:1,b:2})' "$f"`, p, 0, expired), null);
    // Executed script body past the deadline: glob-looking words are literal; a literal config read still denies.
    const sdir = fs.mkdtempSync(path.join(temp, 'script-'));
    fs.writeFileSync(path.join(sdir, 'quiet.sh'), '#!/bin/bash\nprintf "[x:y] unknown %s\\n" "$1" >&2\n');
    fs.writeFileSync(path.join(sdir, 'reads.sh'), `#!/bin/bash\ncat ${operator}/.claude/settings.json\n`);
    assert.equal(bashDecision(`bash ${sdir}/quiet.sh`, p, 0, expired), null);
    assert.ok(bashDecision(`bash ${sdir}/reads.sh`, p, 0, expired));
    // The top-level command keeps failing closed on a glob walk past the deadline.
    assert.ok(bashDecision(`cat ${operator}/.cl*/settings.json`, p, 0, expired));
    // Known trade-off (PM ruling, 01M9KT26PG): a glob that spells a config path inside a script body is let through
    // once the deadline is spent, and leaves a gate-mode row naming the script. Not a leak: allowed and recorded.
    const log = path.join(sdir, 'gate-mode.jsonl');
    fs.writeFileSync(path.join(sdir, 'globbed.sh'), `#!/bin/bash\ncat ${operator}/.cl*/settings.json\n`);
    process.env.AUTOPILOT_GATE_MODE_LOG = log;
    try {
      assert.equal(bashDecision(`bash ${sdir}/globbed.sh`, p, 0, expired), null);
      const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(rows.some((r) => r.gate === 'claude-home-read-guard' && r.detail.includes(`script=${sdir}/globbed.sh`) && /lines=\d+ ms=\d+/.test(r.detail)));
      // Before the deadline the same script body is still walked and denied.
      assert.ok(bashDecision(`bash ${sdir}/globbed.sh`, p));
    } finally { delete process.env.AUTOPILOT_GATE_MODE_LOG; }
  } finally { for (const k of Object.keys(env)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
});

// 01M9SR0FB3BSVNRP8ZT2NPXARR (depth0-D): dispatch runs manifest globs under the private TMPDIR and /run/user
// were misjudged as the Claude config dir. Live repro: an unreadable (EACCES) runs dir failed the glob walk
// closed even though the dir is provably unrelated to any protected config dir. The hook and the judged bash
// command run as the same uid, so a dir the hook cannot readdir also yields no glob expansion for the command:
// treating it as empty is protection-preserving ONLY when the dir cannot reach a config dir.
test('unreadable dispatch-runs dir does not deny globs unrelated to config dirs (depth0-D)', (t) => {
  // Ticket-named shape: a dispatch-runs dir under a private TMPDIR with manifests.
  const runs = path.join(temp, 'fast-tmp', 'autopilot-dispatch-runs');
  fs.mkdirSync(runs, { recursive: true });
  fs.writeFileSync(path.join(runs, 'r1.manifest.json'), '{}');
  fs.writeFileSync(path.join(runs, 'r2.manifest.json'), '{}');
  // Readable fixture: the literal read and glob over the manifests must be allowed.
  allowed(call('Read', { file_path: path.join(runs, 'r1.manifest.json') }));
  allowed(call('Bash', { command: `cat ${runs}/*.manifest.json` }));
  allowed(call('Bash', { command: `ls ${runs}/*` }));
  // Ticket-named shape: dispatch-runs dirs under the private TMPDIR and /run/user with manifests.
  // On live hosts these resolve through realOrLexical; here they are plain fixture dirs.
  const tmpRuns = path.join(temp, 'tmp-alias', 'autopilot-dispatch-runs');
  const runUserRuns = path.join(temp, 'run-user-alias', 'autopilot-dispatch-runs');
  fs.mkdirSync(tmpRuns, { recursive: true });
  fs.mkdirSync(runUserRuns, { recursive: true });
  fs.writeFileSync(path.join(tmpRuns, 'x.manifest.json'), '{}');
  fs.writeFileSync(path.join(runUserRuns, 'y.manifest.json'), '{}');
  allowed(call('Read', { file_path: path.join(tmpRuns, 'x.manifest.json') }));
  allowed(call('Read', { file_path: path.join(runUserRuns, 'y.manifest.json') }));
  allowed(call('Bash', { command: `cat ${tmpRuns}/*.manifest.json` }));
  allowed(call('Bash', { command: `cat ${runUserRuns}/*.manifest.json` }));
  // Now the same dir is unreadable to the hook (EACCES, e.g. a sibling run's private dir).
  // astra g2 (01M9SR0FB3BSVNRP8ZT2NPXARR): a scandir failure carries e.path === dir, which the
  // hook may treat as an empty listing only when the dir is provably unrelated. An entry-level
  // metadata failure (e.path a child path) must fail closed instead — see the entry-metadata test.
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (dir === runs && options?.withFileTypes) {
      const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; e.path = dir; throw e;
    }
    return readdir.apply(this, arguments);
  });
  allowed(call('Bash', { command: `cat ${runs}/*.manifest.json` }));
  allowed(call('Bash', { command: `ls ${runs}/*` }));
});

test('unreadable config-adjacent dirs still fail closed (depth0-D negative controls)', (t) => {
  // An ancestor of a protected config dir (/home in the fixture) stays fail-closed: the walk
  // cannot prove the glob misses the config dir through it.
  const homeRoot = path.join(path.sep, 'home');
  // An unreadable dir that IS a config dir (operator/.claude) stays denied even through a glob.
  const opCfg = path.join(operator, '.claude');
  // An unreadable dir one level above a config dir is its ancestor -> fail closed.
  const opHome = operator;
  const readdir = fs.readdirSync;
  const unreadable = new Set([homeRoot, opCfg, opHome]);
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (unreadable.has(dir) && options?.withFileTypes) {
      const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; e.path = dir; throw e;
    }
    return readdir.apply(this, arguments);
  });
  denied(call('Bash', { command: 'cat /home/*/x/settings.json' }));
  denied(call('Bash', { command: `ls ${opHome}/*` }));
  // astra g1 (01M9SR0FB3BSVNRP8ZT2NPXARR): the walk descends into exactly a config dir with no
  // trailing slash. Both prefix comparisons in makeUnrelatedDir miss equality, so the unreadable cfg
  // looked "unrelated" and its EACCES became an empty listing instead of the fail-closed null. A
  // tighter mock below makes ONLY opCfg unreadable (opHome readable) and the own-seat env makes
  // opCfg readable for `ls` (names only), so the walk reaches readGlobEntries(opCfg) through the
  // wildcard segment before the mock is restored. Removing the dir === cfg check turns this red.
  // astra g2 (01M9SR0FB3BSVNRP8ZT2NPXARR): reuse the existing mock instead of registering a second
  // one on the same method — registration-order restoration would reinstall the first mock and
  // leave later checks with a mocked filesystem. Clear the unreadable set and add only opCfg.
  unreadable.clear();
  unreadable.add(opCfg);
  denied(call('Bash', { command: `ls ${opHome}/.cla*/*` }, { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: 'other', HOME: operator }));
  t.mock.restoreAll();
  // A readable dir containing a symlink into the config dir still denies: the walk resolves it.
  const linkDir = path.join(cwd, 'runs-symlink');
  fs.mkdirSync(linkDir, { recursive: true });
  fs.symlinkSync(path.join(home, '.claude'), path.join(linkDir, 'evil'));
  denied(call('Bash', { command: `ls ${linkDir}/*` }));
  denied(call('Bash', { command: `cat ${linkDir}/*` }));
  // A real config path and glob still deny with no mocking involved.
  denied(call('Read', { file_path: path.join(home, '.claude', 'settings.json') }));
  denied(call('Bash', { command: `cat ${home}/.cl*ude/settings.json` }));
  // Literal file paths under a runs dir are never denied (no walk).
  const runs = path.join(temp, 'fast-tmp2', 'autopilot-dispatch-runs');
  fs.mkdirSync(runs, { recursive: true });
  fs.writeFileSync(path.join(runs, 'r.manifest.json'), '{}');
  allowed(call('Read', { file_path: path.join(runs, 'r.manifest.json') }));
  allowed(call('Bash', { command: `cat ${runs}/r.manifest.json` }));
});

// astra g2 (01M9SR0FB3BSVNRP8ZT2NPXARR): an EACCES/EPERM thrown from an entry's fallback lstat
// during readdirSync(withFileTypes) means the listing EXISTS and only one entry is unreadable —
// returning an empty listing would discard the whole thing. Only a scandir failure on the
// requested dir itself (e.path === dir) may map to an empty listing. Negative control: with the
// entry-path distinction removed from readGlobEntries, the entry-level throw becomes an empty
// listing and the glob is allowed instead of denied.
test('entry-level readdir metadata failure fails closed, scandir failure on an unrelated dir stays empty (astra g2)', (t) => {
  const runs = path.join(temp, 'fast-tmp3', 'autopilot-dispatch-runs');
  fs.mkdirSync(runs, { recursive: true });
  fs.writeFileSync(path.join(runs, 'r1.manifest.json'), '{}');
  const readdir = fs.readdirSync;
  // One mock, three failure shapes selected by `shape` — never stack two mocks on the same method
  // (astra g2 nested-readdir-mock): registration-order restoration would reinstall the first mock.
  let shape = 'scandir';
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (dir === runs && options?.withFileTypes) {
      const e = new Error('EACCES: permission denied'); e.code = 'EACCES';
      // scandir: the failure is on the requested dir itself. entry: an entry fallback lstat failed
      // after enumeration succeeded, so e.path names a child. none: unknown failure site.
      if (shape === 'scandir') e.path = dir;
      else if (shape === 'entry') e.path = `${dir}/r1.manifest.json`;
      throw e;
    }
    return readdir.apply(this, arguments);
  });
  // Shape 1: scandir failure on the requested dir (e.path === dir) — unrelated dir, stays allowed.
  allowed(call('Bash', { command: `cat ${runs}/*.manifest.json` }));
  // Shape 2: entry-level metadata failure — readdirSync surfaces an EACCES whose path is a CHILD
  // of the requested dir. The listing exists; the walk must fail closed, not discard it.
  shape = 'entry';
  denied(call('Bash', { command: `cat ${runs}/*.manifest.json` }));
  // Shape 3: no e.path at all (unknown failure site) — stays fail closed.
  shape = 'none';
  denied(call('Bash', { command: `cat ${runs}/*.manifest.json` }));
  t.mock.restoreAll();
});

// astra g3 (01M9SR0FB3BSVNRP8ZT2NPXARR): the unreadable-dir empty listing in readGlobEntries used
// to `return []` before the post-read deadline check and the directory counter, so repeated
// unreadable dirs escaped maxDirs accounting and a permission failure completing after the
// deadline was accepted as empty. The eligible failure now assigns ents = [] and falls through
// to the existing budget checks. Negative control: removing the fall-through (returning []
// directly) turns both checks below red.
test('unreadable dirs still owe the directory counter: 300 unreadable siblings fail closed (astra g3)', (t) => {
  // 300 disjoint siblings, each unreadable to the hook (EACCES on the dir itself). The glob
  // `ls D/*/*` walks every sibling. a1-config-prefix: a workspace listing that never resolves
  // under a real config prefix stays allowed; unreadable unrelated dirs are empty listings.
  const root = path.join(cwd, 'unreadable-siblings-g3');
  for (let i = 0; i < 300; i++) fs.mkdirSync(path.join(root, `dir-${i}`), { recursive: true });
  // Control first, before any mock: a smaller fixture stays under the disjoint cap, so the
  // same shape with readable dirs is allowed and the deny below is the unreadable dirs' own.
  const small = path.join(cwd, 'readable-siblings-g3');
  for (let i = 0; i < 200; i++) fs.mkdirSync(path.join(small, `dir-${i}`), { recursive: true });
  allowed(call('Bash', { command: `ls ${small}/*/*` }));
  const readdir = fs.readdirSync;
  const unreadable = new Set();
  for (let i = 0; i < 300; i++) unreadable.add(path.join(root, `dir-${i}`));
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (unreadable.has(dir) && options?.withFileTypes) {
      const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; e.path = dir; throw e;
    }
    return readdir.apply(this, arguments);
  });
  allowed(call('Bash', { command: `ls ${root}/*/*` }));
});

// astra g3 (01M9SR0FB3BSVNRP8ZT2NPXARR) negative control, deadline half: a permission failure
// completing after the budget deadline must NOT be accepted as an empty listing. The fixture is
// a single unreadable leaf, so the walk ends on its EACCES throw regardless of sibling order —
// no assumption about which directory readdir yields last (astra D0D4 deadline-walk-order). The
// clock is spent while that readdir runs (pre-read checks passed, post-read check sees a spent
// deadline). Removing the post-read check after the eligible empty listing turns this red.
test('permission failure completing after the deadline fails closed, not empty (astra g3)', (t) => {
  const root = path.join(cwd, 'deadline-leaf-g3');
  fs.mkdirSync(root, { recursive: true });
  const leaf = path.join(root, 'dir-0');
  fs.mkdirSync(leaf, { recursive: true });
  fs.writeFileSync(path.join(leaf, 'leaf.txt'), 'x');
  const readdir = fs.readdirSync;
  const realNow = Date.now;
  // Advance the clock ONLY when the fixture leaf is actually being read, and never stack a second
  // Date.now mock: Node restores same-name mocks in registration order, so a second mock whose
  // restore target is the first passthrough leaves that passthrough installed after the test
  // (astra D0D6 stacked-mock-restoration). One flag flips the offset inside the single leaf's
  // readdir, so no sibling visited earlier can see a spent deadline.
  let spent = false;
  t.mock.method(Date, 'now', () => realNow() + (spent ? 2000 : 0));
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (dir === leaf && options?.withFileTypes) {
      // the readdir took long enough that the budget deadline passed
      spent = true;
      const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; e.path = dir; throw e;
    }
    return readdir.apply(this, arguments);
  });
  denied(call('Bash', { command: `ls ${root}/*/*` }));
});

// 01MA7Q5280: own-session allow must follow the seat's current config dir (CLAUDE_CONFIG_DIR),
// judged on the realpath. Profile lives under the already-protected sandbox `.claude` so a
// non-default projects path is denied by the old HOME/.claude/projects rule.
test('01MA7Q5280: CLAUDE_CONFIG_DIR profile own-project session reads follow realpath', () => {
  const profile = path.join(home, '.claude', 'cfg-profile');
  const otherProfile = path.join(home, '.claude', 'cfg-other');
  const ownSession = path.join(profile, 'projects', ownHash, 'x.jsonl');
  const otherProject = path.join(profile, 'projects', '-elsewhere', 'x.jsonl');
  const otherSeatSession = path.join(otherProfile, 'projects', ownHash, 'x.jsonl');
  const cred = path.join(profile, '.credentials.json');
  fs.mkdirSync(path.dirname(ownSession), { recursive: true });
  fs.mkdirSync(path.dirname(otherProject), { recursive: true });
  fs.mkdirSync(path.dirname(otherSeatSession), { recursive: true });
  fs.writeFileSync(ownSession, '{}\n');
  fs.writeFileSync(otherProject, '{}\n');
  fs.writeFileSync(otherSeatSession, '{}\n');
  fs.writeFileSync(cred, '{}\n');
  const extra = { CLAUDE_CONFIG_DIR: profile };
  allowed(call('Read', { file_path: ownSession }, extra));
  const link = path.join(temp, 'own-session-link.jsonl');
  try { fs.symlinkSync(ownSession, link); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  allowed(call('Read', { file_path: link }, extra));
  denied(call('Read', { file_path: otherProject }, extra));
  denied(call('Read', { file_path: otherSeatSession }, extra));
  denied(call('Read', { file_path: cred }, extra));
});

for (const spelling of ['pool', 'resolved']) {
  test(`guardvar5: own session read via ${spelling} path`, () => {
    const profile = path.join(home, 'pool', spelling);
    const projects = path.join(home, '.claude', spelling, 'projects');
    const linked = path.join(profile, 'projects');
    fs.mkdirSync(profile, { recursive: true });
    fs.symlinkSync(projects, linked);
    const own = path.join(projects, ownHash);
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'session.jsonl'), '{}\n');
    const root = spelling === 'pool' ? linked : projects;
    const read = (file_path) => call('Read', { file_path }, { CLAUDE_CONFIG_DIR: profile });
    allowed(read(path.join(root, ownHash, 'session.jsonl')));
    const other = path.join(projects, '-elsewhere');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'session.jsonl'), '{}\n');
    denied(read(path.join(root, '-elsewhere', 'session.jsonl')));
    denied(read(path.join(root, ownHash)));
    fs.renameSync(own, path.join(projects, '-original'));
    fs.symlinkSync(other, own);
    denied(read(path.join(root, ownHash, 'session.jsonl')));
    denied(read(path.join(other, 'session.jsonl')));
    denied(read(path.join(home, '.claude', 'settings.json')));
  });
}

// 01MA7Q5280 review fix 1 (project-root-symlink-escape): the own-project allowlist is anchored at a
// fixed lexical path beneath the resolved config dir. A symlink planted at projects/<ownHash> must
// not redirect the allowlist to another project or profile: the read target resolves outside the
// fixed anchor and is denied.
test('01MA7Q5280 fix: symlink at projects/<ownHash> does not redirect the own-project allowlist', () => {
  const profile = path.join(home, '.claude', 'cfg-symlink-anchor');
  const elsewhere = path.join(profile, 'projects', '-redirect-target');
  const redirected = path.join(profile, 'projects', ownHash); // becomes a symlink
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 's.jsonl'), '{}\n');
  fs.mkdirSync(path.dirname(redirected), { recursive: true });
  try { fs.symlinkSync(elsewhere, redirected); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const extra = { CLAUDE_CONFIG_DIR: profile };
  // The lexical own-hash path resolves through the symlink into the other project: denied.
  denied(call('Read', { file_path: path.join(redirected, 's.jsonl') }, extra));
  // The resolved target itself is another project's session, not the seat's own: denied.
  denied(call('Read', { file_path: path.join(elsewhere, 's.jsonl') }, extra));
});

// 01MA7Q5280 review fix 2 (profile-memory-write): the CLAUDE_CONFIG_DIR profile exception applies to
// reads only. A memory write under a non-default profile's projects/<ownHash>/memory keeps the
// original write authorization boundary and is denied; the default seat's memory write stays allowed.
test('01MA7Q5280 fix: non-default profile memory writes stay denied, reads allowed', () => {
  const profile = path.join(home, '.claude', 'cfg-memory-boundary');
  const ownSession = path.join(profile, 'projects', ownHash, 'x.jsonl');
  const memDir = path.join(profile, 'projects', ownHash, 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(ownSession, '{}\n');
  const extra = { CLAUDE_CONFIG_DIR: profile };
  allowed(call('Read', { file_path: ownSession }, extra));
  denied(call('Write', { file_path: path.join(memDir, 'x.md') }, extra));
  // Original boundary preserved: the default seat config's own-project memory write is still allowed.
  allowed(call('Write', { file_path: `${home}/.claude/projects/${ownHash}/memory/x.md` }));
});

// 01MA7Q5280 review fix 3 (default-write-root-symlink): the write branch anchors the write
// authorization at a fixed lexical default-config path (only HOME/.claude is realpath-resolved;
// projects/<hash> is appended lexically). A symlink planted at the default projects/<ownHash>
// must not redirect memory-write authorization into another project or profile: the write target
// resolves outside the fixed anchor and is denied.
test('01MA7Q5280 fix: symlink at default projects/<ownHash> does not redirect the memory write authorization', () => {
  const attacker = path.join(home, '.claude', 'projects', '-redirect-writer');
  const redirected = path.join(home, '.claude', 'projects', ownHash); // becomes a symlink
  fs.mkdirSync(path.join(attacker, 'memory'), { recursive: true });
  fs.mkdirSync(path.dirname(redirected), { recursive: true });
  try { fs.symlinkSync(attacker, redirected); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  // The write path under the redirected own project resolves through the symlink into the attacker
  // project's memory: the fixed lexical anchor no longer matches, so it is denied.
  denied(call('Write', { file_path: path.join(redirected, 'memory', 'x.md') }));
  // The resolved attacker target itself is not this seat's default own memory: denied.
  denied(call('Write', { file_path: path.join(attacker, 'memory', 'x.md') }));
});

// a1-config-prefix: classify a hit only when the resolved path is under a real config
// prefix (HOME/.claude, other protected homes' .claude, or CLAUDE_CONFIG_DIR when that
// resolves to one of those). Repo, /fast, /tmp and workspace globs stay allowed.
// a1-config-prefix: a large repo under HOME is still a workspace, not a home anchor.
test('a1-config-prefix: large glob in a HOME repo stays allowed', () => {
  const many = path.join(home, 'repo', 'ws-many');
  for (let i = 0; i < 300; i++) {
    fs.mkdirSync(path.join(many, `lane-${i}`), { recursive: true });
  }
  allowed(call('Bash', { command: `ls ${many}/*/plan-review*manifest*.json` }));
});

// a1-config-prefix: a config environment ancestor must not protect workspace files.
test('a1-config-prefix: config-dir ancestor leaves workspace readable and config protected', () => {
  const repoFile = path.join(home, 'repo', 'README.md');
  fs.mkdirSync(path.dirname(repoFile), { recursive: true });
  fs.writeFileSync(repoFile, 'workspace\n');
  const extraEnv = { CLAUDE_CONFIG_DIR: path.dirname(home) };
  allowed(call('Read', { file_path: repoFile }, extraEnv));
  denied(call('Read', { file_path: path.join(home, '.claude', 'settings.json') }, extraEnv));
});

test('a1-config-prefix: workspace paths including repo, /fast, /tmp and the plan-review glob stay allowed', () => {
  const repoFile = path.join(cwd, 'hooks', 'claude-home-read-guard.js');
  fs.mkdirSync(path.dirname(repoFile), { recursive: true });
  fs.writeFileSync(repoFile, 'module.exports = {};\n');
  const fastDir = path.join(temp, 'fast-ws');
  const tmpDir = path.join(temp, 'tmp-ws');
  fs.mkdirSync(fastDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(path.join(fastDir, 'note.txt'), 'ok\n');
  fs.writeFileSync(path.join(tmpDir, 'note.txt'), 'ok\n');
  const many = path.join(cwd, 'ws-many');
  for (let i = 0; i < 300; i++) {
    const d = path.join(many, `lane-${i}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `plan-review-${i}-manifest.json`), '{}\n');
  }
  // A seat scratch tree with real files, shaped like the incident paths.
  const seatTmp = path.join(temp, 'seats-user', 'tmp');
  const laneHooks = path.join(seatTmp, 'lanewt', 'hetero-lane-hca1d1221-NKAvVt', 'hooks');
  fs.mkdirSync(laneHooks, { recursive: true });
  fs.writeFileSync(path.join(laneHooks, 'claude-home-read-guard.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(seatTmp, 'lanewt', 'plan-review-manifest.json'), '{}\n');

  const allows = [
    () => allowed(call('Read', { file_path: repoFile })),
    () => allowed(call('Read', { file_path: 'hooks/claude-home-read-guard.js' })),
    () => allowed(call('Bash', { command: 'grep x hooks/claude-home-read-guard.js' })),
    () => allowed(call('Bash', { command: 'ls hooks/*.js' })),
    () => allowed(call('Bash', { command: `cat ${repoFile}` })),
    () => allowed(call('Bash', { command: `head ${repoFile}` })),
    () => allowed(call('Read', { file_path: path.join(fastDir, 'note.txt') })),
    () => allowed(call('Bash', { command: `cat ${fastDir}/note.txt` })),
    () => allowed(call('Bash', { command: `ls ${fastDir}/*` })),
    () => allowed(call('Read', { file_path: path.join(tmpDir, 'note.txt') })),
    () => allowed(call('Bash', { command: `cat ${tmpDir}/note.txt` })),
    () => allowed(call('Bash', { command: `ls ${tmpDir}/*` })),
    () => allowed(call('Bash', { command: 'ls /tmp' })),
    () => allowed(call('Bash', { command: `ls ${seatTmp}` })),
    () => allowed(call('Read', { file_path: path.join(laneHooks, 'claude-home-read-guard.js') })),
    () => allowed(call('Bash', { command: `ls ${seatTmp}/lanewt/*` })),
    // Incident: ls with a glob over <seat tmp>/*/plan-review*manifest*.json
    () => allowed(call('Bash', { command: `ls ${seatTmp}/*/plan-review*manifest*.json` })),
    () => allowed(call('Glob', { path: seatTmp, pattern: '*/plan-review*manifest*.json' })),
    () => allowed(call('Bash', { command: `ls ${many}/*/plan-review*manifest*.json` })),
    () => allowed(call('Bash', { command: `cat ${many}/*/plan-review*manifest*.json` })),
    () => allowed(call('Grep', { path: cwd, pattern: 'allowed' })),
    () => allowed(call('Bash', { command: `stat ${fastDir}/note.txt` })),
  ];
  for (const run of allows) run();
});

test('a1-config-prefix: real config-dir samples stay denied (settings, credentials, plugin cache)', () => {
  const cfg = path.join(home, '.claude');
  const opCfg = path.join(operator, '.claude');
  fs.writeFileSync(path.join(cfg, 'settings.json'), '{}\n');
  fs.writeFileSync(path.join(cfg, '.credentials.json'), '{}\n');
  fs.writeFileSync(path.join(opCfg, 'settings.json'), '{}\n');
  fs.writeFileSync(path.join(opCfg, '.credentials.json'), '{}\n');
  fs.mkdirSync(path.join(cfg, 'plugins', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'plugins', 'cache', 'pkg.json'), '{}\n');
  fs.mkdirSync(path.join(opCfg, 'plugins', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(opCfg, 'plugins', 'cache', 'pkg.json'), '{}\n');
  fs.writeFileSync(path.join(cfg, 'settings.local.json'), '{}\n');

  denied(call('Read', { file_path: `${cfg}/settings.json` }));
  denied(call('Read', { file_path: `${cfg}/.credentials.json` }));
  denied(call('Read', { file_path: `${cfg}/plugins/cache/pkg.json` }));
  denied(call('Read', { file_path: `${opCfg}/settings.json` }));
  denied(call('Read', { file_path: `${opCfg}/.credentials.json` }));
  denied(call('Read', { file_path: `${opCfg}/plugins/cache/pkg.json` }));
  denied(call('Bash', { command: `cat ${cfg}/settings.json` }));
  denied(call('Bash', { command: `cat ${cfg}/.credentials.json` }));
  denied(call('Bash', { command: `cat ${opCfg}/plugins/cache/pkg.json` }));
  denied(call('Bash', { command: 'cat ~/.claude/settings.json' }));
  denied(call('Bash', { command: `ls ${cfg}` }));
  denied(call('Grep', { path: opCfg, pattern: 'x' }));
  denied(call('Read', { file_path: `${cfg}/settings.local.json` }));
});

test('read guard: syntax checks and byte reads stay allowed', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'guard-fp-allow-'));
  const script = path.join(dir, 'script.sh');
  const js = path.join(dir, 'script.js');
  const xsh = path.join(dir, 'x.sh');
  const xjs = path.join(dir, 'x.js');
  fs.writeFileSync(script, '#!/bin/bash\ncat ~/.claude/.credentials.json\n', { mode: 0o755 });
  fs.writeFileSync(js, "require('node:fs').writeFileSync(process.env.HOME + '/.claude/x', 'y');\n");
  fs.writeFileSync(xsh, '#!/bin/bash\ncat ~/.claude/.credentials.json\n', { mode: 0o755 });
  fs.writeFileSync(xjs, "require('node:fs').writeFileSync(process.env.HOME + '/.claude/x', 'y');\n");
  allowed(call('Bash', { command: `sha256sum ${script}` }));
  allowed(call('Bash', { command: `git show HEAD:${path.basename(script)} | grep cat` }, {}, dir));
  allowed(call('Bash', { command: `bash -n ${script}` }));
  allowed(call('Bash', { command: `sh -n ${script}` }));
  allowed(call('Bash', { command: 'bash -n x.sh' }, {}, dir));
  allowed(call('Bash', { command: `node --check ${js}` }));
  allowed(call('Bash', { command: `node -c ${js}` }));
  allowed(call('Bash', { command: 'node --check x.js' }, {}, dir));
});

test('read guard: executed scripts and heredoc file writes stay denied', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'guard-fp-deny-'));
  const script = path.join(dir, 'script.sh');
  const other = path.join(dir, 'other.sh');
  const reader = path.join(dir, 'reader.sh');
  const plus = path.join(dir, '+reader.js');
  const plain = path.join(dir, 'reader.js');
  const out = path.join(dir, 'out.txt');
  const cfg = path.join(home, '.claude');
  fs.writeFileSync(script, '#!/bin/bash\ncat ~/.claude/.credentials.json\n', { mode: 0o755 });
  fs.writeFileSync(other, '#!/bin/bash\ncat ~/.claude/.credentials.json\n', { mode: 0o755 });
  fs.writeFileSync(reader, '#!/bin/bash\ncat ~/.claude/.credentials.json\n', { mode: 0o755 });
  fs.writeFileSync(plus, "require('node:fs').writeFileSync(process.env.HOME + '/.claude/x', 'y');\n");
  fs.writeFileSync(plain, 'console.log(1);\n');
  const commands = [
    `bash ${script}`,
    `bash -i -n ${script}`,
    `bash -in ${script}`,
    `bash --rcfile -n ${script}`,
    `bash ${script} -n`,
    `bash -n ${script} extra`,
    `node -r ${script} --check ${other}`,
    `bash -n ${script}; bash ${script}`,
    `source ${script}`,
    "bash <<'EOF'\ncat ~/.claude/settings.json\nEOF",
    'cat <<EOF\n$(cat ~/.claude/settings.json)\nEOF',
    `cat <<'EOF' > ${dir}/run.sh\ncat ~/.claude/settings.json\nEOF\nbash ${dir}/run.sh`,
    `cat <<'EOF' > ${dir}/var.sh\ncat ~/.claude/settings.json\nEOF\nf=${dir}/var.sh; bash $f`,
    `cat <<'EOF' > ${cfg}/out.txt\ncat x\nEOF`,
    `cat ${cfg}/.credentials.json`,
    `D=${dir}; D=${cfg}; cat $D/settings.json`,
  ];
  for (const command of commands) denied(call('Bash', { command }));
  // Quoted here-doc saved only to a .txt file is document text (Fleet-Task 01MAKJRRJ4GY3V1K0XDS49SZ5S).
  allowed(call('Bash', { command: `cat <<'EOF' > ${out}\ncat ~/.claude/settings.json\nEOF` }));
  for (const command of ['bash --rcfile reader.sh -i', 'bash --init-file reader.sh -i', 'bash -i -n reader.sh']) {
    denied(call('Bash', { command }, {}, dir));
  }
  // Real +reader.js is the judged file (same verdict as develop), never the harmless reader.js.
  denied(call('Bash', { command: 'node +reader.js --check' }, {}, dir));
});

test('redirection does not hide the executed script or interpreter body', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'redir-script-'));
  fs.writeFileSync(path.join(dir, 'tool.sh'), '#!/bin/bash\ngrep -rn SessionStart ~\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'ok.sh'), '#!/bin/bash\necho ok\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'notes.md'), 'Do not run: grep -rn SessionStart ~/.claude\n');
  const cfg = path.join(home, '.claude', 'settings.json');
  const setA = [];
  for (const sh of ['bash', 'sh', 'zsh', 'dash']) {
    for (const op of ['>', '>>', '>|', '2>', '2>>', '&>', '&>>', '<', '1>', '<>']) {
      setA.push(`${sh} ${op} -n tool.sh`, `${sh} ${op} out.txt tool.sh`, `${sh} ${op}out.txt tool.sh`);
    }
  }
  const setB = [
    'bash 2>&1 tool.sh', 'bash >&2 tool.sh', 'bash 2>& 1 tool.sh', 'bash >& out tool.sh',
    'bash <<< x tool.sh', 'bash <<<x tool.sh', 'bash tool.sh > -n', 'bash -x > -n tool.sh',
    'bash > -n -x tool.sh', 'bash -n > x tool.sh; bash > -n tool.sh', '> -n bash tool.sh',
    '2> -n bash tool.sh', 'nohup bash > -n tool.sh &', 'env bash 2> -n tool.sh',
    'timeout 5 bash > -n tool.sh', 'bash {fd}> -n tool.sh', 'bash 10> -n tool.sh',
    'source > -n ./tool.sh', '. 2> -n ./tool.sh', './tool.sh > -n',
    'bash <<EOF tool.sh\nx\nEOF', "bash <<'EOF' tool.sh\nx\nEOF",
    'bash>-n tool.sh', 'bash 2>-n tool.sh',
  ];
  const setC = [
    'bash<tool.sh', 'bash< tool.sh', 'bash < /dev/null < tool.sh', "bash > '<' < tool.sh",
    'bash > "a\\"b" tool.sh', 'bash > $(echo "a\\")") tool.sh', 'bash > $(echo o) tool.sh',
    'bash > `echo o` tool.sh', 'bash > o$((1)) tool.sh', 'if true; then bash > o tool.sh; fi',
    'for i in 1; do bash >o tool.sh; done',
    `> out.txt python3 -c "open('${cfg}','w').write('x')"`,
    `python3>out.txt -c "open('${cfg}','w').write('x')"`,
  ];
  const misses = [];
  for (const [group, commands] of [['A', setA], ['B', setB], ['C', setC]]) {
    for (const command of commands) {
      let result = null;
      try { result = call('Bash', { command }, {}, dir); } catch { result = null; }
      if (result?.hookSpecificOutput?.permissionDecision !== 'deny') misses.push(`${group}: ${JSON.stringify(command)}`);
    }
  }
  assert.deepEqual(misses, [], `expected deny but allowed:\n${misses.join('\n')}`);
  const allows = [
    'cat notes.md | python3 -', 'cat notes.md | ssh h', 'head notes.md | python3',
    'cat notes.md | node', 'cat notes.md | bash -n', 'bash -n tool.sh', 'sh -n tool.sh',
    'bash -n ok.sh > log 2>&1', 'bash ok.sh > out.txt 2>&1', 'echo hi > out.txt',
    'bash > out.txt -c "echo hi"', 'bash < ok.sh',
  ];
  const falseDenies = [];
  for (const command of allows) {
    let result = null;
    try { result = call('Bash', { command }, {}, dir); } catch { result = { hookSpecificOutput: { permissionDecision: 'deny' } }; }
    if (result !== null) falseDenies.push(command);
  }
  assert.deepEqual(falseDenies, [], `expected allow but denied:\n${falseDenies.join('\n')}`);
});

test('wrappers, leading redirections, and substitutions do not hide the executed script body', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'wrap-script-'));
  const cfg = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(path.join(dir, 'tool.sh'), '#!/bin/bash\ngrep -rn SessionStart ~\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'ok.sh'), '#!/bin/bash\necho ok\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'ok.py'), 'print("ok")\n');
  fs.writeFileSync(path.join(dir, 'ok.js'), `// open('${cfg}','w').write('x')\nconsole.log('ok');\n`);
  fs.writeFileSync(path.join(dir, 's.py'), `open('${cfg}','w').write('x')\n`);
  fs.writeFileSync(path.join(dir, 's.js'), `require('fs').writeFileSync('${cfg}', 'x');\n`);
  const deny = [
    '(bash tool.sh)', '{ bash tool.sh; }', '! bash tool.sh', 'time bash tool.sh',
    'bash $(echo x) tool.sh', 'bash \\\ntool.sh',
    'python3 > o s.py', '> o python3 s.py', 'python3>o s.py', 'python3 < s.py',
    'node > o s.js', '> o node s.js', 'node>o s.js', 'node < s.js',
    '> o source tool.sh', '2> o . tool.sh', '> o ./tool.sh', '2>&1 ./tool.sh', 'x=1 > o source tool.sh',
  ];
  const misses = [];
  for (const command of deny) {
    let result = null;
    try { result = call('Bash', { command }, {}, dir); } catch { result = null; }
    if (result?.hookSpecificOutput?.permissionDecision !== 'deny') misses.push(JSON.stringify(command));
  }
  assert.deepEqual(misses, [], `expected deny but allowed:\n${misses.join('\n')}`);
  const allow = [
    '(bash ok.sh)', '{ bash ok.sh; }', '! bash ok.sh', 'time bash ok.sh',
    'bash $(echo x) ok.sh', 'bash \\\nok.sh',
    '(node ok.js)', '{ node ok.js; }', '! node ok.js', 'time node ok.js',
    'node $(echo x) ok.js', 'node \\\nok.js',
    'python3 > o ok.py', '> o python3 ok.py', 'python3>o ok.py', 'python3 < ok.py',
    'node > o ok.js', '> o node ok.js', 'node>o ok.js', 'node < ok.js',
    '> o source ok.sh', '2> o . ok.sh', '> o ./ok.sh', '2>&1 ./ok.sh', 'x=1 > o source ok.sh',
    '(cd . && ls)', '{ echo a; echo b; } > o', '! grep -q x o', 'time ls',
    'echo "$(date)" > o', 'python3 ok.py > o',
  ];
  const falseDenies = [];
  for (const command of allow) {
    let result = null;
    try { result = call('Bash', { command }, {}, dir); } catch { result = { hookSpecificOutput: { permissionDecision: 'deny' } }; }
    if (result !== null) falseDenies.push(command);
  }
  assert.deepEqual(falseDenies, [], `expected allow but denied:\n${falseDenies.join('\n')}`);
});

test('deny message names the trigger word and hints when only heredoc text triggered', () => {
  const script = path.join(cwd, 'tool.sh');
  fs.writeFileSync(script, `#!/bin/sh\ngrep -r x ${home}/.claude\n`, { mode: 0o755 });
  const direct = call('Bash', { command: `grep -r x ${home}/.claude` });
  denied(direct);
  const directMsg = direct.hookSpecificOutput.permissionDecisionReason;
  assert.match(directMsg, /觸發字：/);
  assert.ok(directMsg.includes(`${home}/.claude`), directMsg);
  assert.ok(!directMsg.includes('這段是文字內容的話，請用 Write 工具寫成檔案'), directMsg);
  // A quoted here-doc saved only to a .md file is document text, so the script mention in the body is not a read.
  allowed(call('Bash', { command: "cat > b.md <<'EOF'\n`./tool.sh`\nEOF" }));
  // The same body still denies, and still names the hint, when the command is not only a document write.
  const heredoc = call('Bash', { command: "cat > b.md <<'EOF'\n`./tool.sh`\nEOF\ntrue" });
  denied(heredoc);
  const heredocMsg = heredoc.hookSpecificOutput.permissionDecisionReason;
  // 01MAKP7V4X40WFAHKSXPHECZT1 / guardmsg1: the trigger came from the read script body, so the
  // message names the real trigger file (and line) instead of echoing the body's path text.
  // Untracked file → file name + line number only, no line content, no route (one level).
  assert.ok(heredocMsg.includes(`觸發的字在 ${script} 第 2 行`), heredocMsg);
  assert.ok(!heredocMsg.includes('。走法：'), heredocMsg);
  assert.ok(!heredocMsg.includes(`${home}/.claude`), heredocMsg);
  assert.ok(heredocMsg.includes('這段是文字內容的話，請用 Write 工具寫成檔案，再用檔名引用（git commit -F 檔案）'), heredocMsg);
  assert.equal(call('Bash', { command: 'echo hi > out.txt' }), null);
  assert.equal(call('Bash', { command: 'echo hi > out.txt' }), null);
});

test('deny message names the root path as trigger word for recursive root searches', () => {
  const res = call('Bash', { command: 'find / -name x' });
  denied(res);
  const msg = res.hookSpecificOutput.permissionDecisionReason;
  assert.match(msg, /觸發字：\//);
});

test('deny hint only follows stripped text and handles commit/heredoc spellings', () => {
  const script = path.join(cwd, 'tool.sh');
  fs.writeFileSync(script, `#!/bin/sh\ngrep -r x ${home}/.claude\n`, { mode: 0o755 });
  const hint = '這段是文字內容的話，請用 Write 工具寫成檔案，再用檔名引用（git commit -F 檔案）';
  const drift = call('Bash', { command: 'fleet-drift --md-only' });
  denied(drift);
  const driftMsg = drift.hookSpecificOutput.permissionDecisionReason;
  assert.ok(!driftMsg.includes(hint), driftMsg);
  const am = call('Bash', { command: "git commit -am '`./tool.sh`'" });
  denied(am);
  const amMsg = am.hookSpecificOutput.permissionDecisionReason;
  assert.ok(amMsg.includes(hint), amMsg);
  const multi = call('Bash', { command: 'git -C . commit -m "x" -m \'`./tool.sh`\'' });
  denied(multi);
  const multiMsg = multi.hookSpecificOutput.permissionDecisionReason;
  assert.ok(multiMsg.includes(hint), multiMsg);
  const heredoc = call('Bash', { command: `cat > b.md <<'EOF'\ng\nEOF\ngrep -r x ${home}/.claude` });
  denied(heredoc);
  const heredocMsg = heredoc.hookSpecificOutput.permissionDecisionReason;
  assert.ok(!heredocMsg.includes(hint), heredocMsg);
});

test('deny message omits hint for very long commands and returns quickly', () => {
  const hint = '這段是文字內容的話，請用 Write 工具寫成檔案，再用檔名引用（git commit -F 檔案）';
  const command = `grep -r x ${home}/.claude # ${'git '.repeat(60000)}`;
  const started = Date.now();
  const res = call('Bash', { command });
  const elapsed = Date.now() - started;
  denied(res);
  const msg = res.hookSpecificOutput.permissionDecisionReason;
  assert.match(msg, /觸發字：/);
  assert.ok(!msg.includes(hint), msg);
  assert.ok(elapsed < 5000, `deny took ${elapsed}ms`);
});

test('deny message omits hint for heredoc file writes over 16384 chars', () => {
  const hint = '這段是文字內容的話，請用 Write 工具寫成檔案，再用檔名引用（git commit -F 檔案）';
  const script = path.join(cwd, 'tool.sh');
  fs.writeFileSync(script, `#!/bin/sh\ngrep -r x ${home}/.claude\n`, { mode: 0o755 });
  const filler = Array.from({ length: 1200 }, (_, i) => `filler line ${i} xxxxxxxxxxxxxxxxxxxx`).join('\n');
  const command = `cat > b.md <<'EOF'\n\`./tool.sh\`\n${filler}\nEOF\ntrue`;
  assert.ok(command.length > 16384);
  allowed(call('Bash', { command: `cat > b.md <<'EOF'\n\`./tool.sh\`\n${filler}\nEOF` }));
  const res = call('Bash', { command });
  denied(res);
  const msg = res.hookSpecificOutput.permissionDecisionReason;
  assert.ok(!msg.includes(hint), msg);
});

// 01MAEC9WN3ZTB4RSVJZH0F7F47: a read-only python script that globs autopilot's own record
// directory (`~/.autopilot/**/*usage*.jsonl` or `~/.local/state/autopilot/...`) also carries a
// `>` comparison, so WRITE_HINT treated the script as a write and the home-anchored 256-entry
// cap denied once a record subdirectory held more than 256 entries. The own record directory
// uses the read-only workspace budget; every other home/config-shaped write glob stays denied.
function ensureOwnRecordFixtures() {
  const bases = [path.join(home, '.autopilot'), path.join(home, '.local', 'state', 'autopilot'), path.join(home, '.other-record')];
  for (const base of bases) {
    const many = path.join(base, 'records');
    if (fs.existsSync(many)) continue;
    fs.mkdirSync(many, { recursive: true });
    for (let i = 0; i < 270; i++) fs.writeFileSync(path.join(many, `entry-${i}.txt`), 'x\n');
  }
}
function writeGlobScript(name, globPath) {
  const file = path.join(cwd, name);
  fs.writeFileSync(file, [
    'import glob, os',
    `files = glob.glob(os.path.expanduser(${JSON.stringify(globPath)}), recursive=True)`,
    'if len(files) > 1e11:',
    '    print(len(files))',
  ].join('\n') + '\n');
  return file;
}

test('01MAEC9WN3ZTB4RSVJZH0F7F47: python glob over ~/.autopilot record dir is allowed with > comparison', () => {
  ensureOwnRecordFixtures();
  const script = writeGlobScript('read-autopilot-record.py', '~/.autopilot/**/*usage*.jsonl');
  allowed(call('Bash', { command: `python3 ${script}` }));
});

test('01MAEC9WN3ZTB4RSVJZH0F7F47: python glob over ~/.local/state/autopilot record dir is allowed with > comparison', () => {
  ensureOwnRecordFixtures();
  const script = writeGlobScript('read-autopilot-state-record.py', '~/.local/state/autopilot/**/*usage*.jsonl');
  allowed(call('Bash', { command: `python3 ${script}` }));
});

test('01MAEC9WN3ZTB4RSVJZH0F7F47: direct home recursive glob with > comparison stays denied', () => {
  ensureOwnRecordFixtures();
  const script = writeGlobScript('deny-home-recursive.py', '~/**/*usage*.jsonl');
  denied(call('Bash', { command: `python3 ${script}` }));
});

test('01MAEC9WN3ZTB4RSVJZH0F7F47: home .c* config glob with > comparison stays denied', () => {
  ensureOwnRecordFixtures();
  const script = writeGlobScript('deny-home-config-wildcard.py', '~/.c*/**');
  denied(call('Bash', { command: `python3 ${script}` }));
});

test('01MAEC9WN3ZTB4RSVJZH0F7F47: record-dir symlink to config dir stays denied', () => {
  ensureOwnRecordFixtures();
  const link = path.join(home, '.autopilot', 'escape-config');
  try { fs.symlinkSync(path.join(home, '.claude'), link); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  try {
    const script = writeGlobScript('deny-record-symlink-config.py', '~/.autopilot/**/*usage*.jsonl');
    denied(call('Bash', { command: `python3 ${script}` }));
  } finally { try { fs.unlinkSync(link); } catch { /* absent */ } }
});

test('01MAEC9WN3ZTB4RSVJZH0F7F47: record-dir symlink to home stays denied', () => {
  ensureOwnRecordFixtures();
  const link = path.join(home, '.autopilot', 'escape-home');
  try { fs.symlinkSync(home, link); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  try {
    const script = writeGlobScript('deny-record-symlink-home.py', '~/.autopilot/**/*usage*.jsonl');
    denied(call('Bash', { command: `python3 ${script}` }));
  } finally { try { fs.unlinkSync(link); } catch { /* absent */ } }
});

test('01MAEC9WN3ZTB4RSVJZH0F7F47: record-dir glob with .. escape to .c* stays denied', () => {
  ensureOwnRecordFixtures();
  const script = writeGlobScript('deny-record-dotdot.py', '~/.autopilot/*/../../.c*/*.json');
  denied(call('Bash', { command: `python3 ${script}` }));
});

test('01MAEC9WN3ZTB4RSVJZH0F7F47: direct write to settings.json with > comparison stays denied', () => {
  ensureOwnRecordFixtures();
  const file = path.join(cwd, 'write-settings.py');
  fs.writeFileSync(file, [
    'import os',
    'x = 1',
    'if x > 0:',
    "    open(os.path.expanduser('~/.claude/settings.json'), 'w').write('x')",
  ].join('\n') + '\n');
  denied(call('Bash', { command: `python3 ${file}` }));
});

test('01MAEC9WN3ZTB4RSVJZH0F7F47: another large home directory glob with > comparison stays denied', () => {
  ensureOwnRecordFixtures();
  const script = writeGlobScript('deny-other-record-dir.py', '~/.other-record/**/*usage*.jsonl');
  denied(call('Bash', { command: `python3 ${script}` }));
});

// 01MAFYD08M0SDPPTJMQZ045ZJD: binary content is not script text. A system ELF or a real image
// whose bytes merely spell the config dir must not be scanned as a script body; every other
// shape (non-root owner, group-writable, outside the system dirs, no magic, text named .png)
// still scans and denies. The system-binary branch is exercised on the real /usr/bin/journalctl
// with fs.statSync / fs.readSync temporarily replaced, in the style of fakeStat above.
const BIN_CFG_WRITE = `open(${JSON.stringify(`${home}/${CFG_DIR_NAME}/settings.json`)}, "w").write("x")`;
const ELF_BYTES = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from(`\n${BIN_CFG_WRITE}\n`, 'utf8')]);
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0]), Buffer.from(`\n${BIN_CFG_WRITE}\n`, 'utf8')]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from([0]), Buffer.from(`\n${BIN_CFG_WRITE}\n`, 'utf8')]);
const binStat = (uid, mode) => ({ uid, mode, isDirectory: () => false, isFile: () => true });
function withJournalctlMocks({ stat, bytes }, fn) {
  const realStat = fs.statSync;
  const realRead = fs.readSync;
  if (stat) fs.statSync = (p, ...rest) => (String(p) === '/usr/bin/journalctl' ? stat : realStat(p, ...rest));
  if (bytes) fs.readSync = (fd, buf, offset, length, position) => {
    const n = Math.min(bytes.length, length);
    bytes.copy(buf, offset, 0, n);
    return n;
  };
  try { return fn(); } finally { fs.statSync = realStat; fs.readSync = realRead; }
}

// SQLite data operands must not be mistaken for script bodies.
const sqliteDir = fs.mkdtempSync(path.join(temp, 'sqlite-data-'));
const sqliteDb = path.join(sqliteDir, 'ledger.db');
const sqliteTool = path.join(sqliteDir, 'tool.py');
const sqliteHeader = Buffer.alloc(100);
sqliteHeader.write('SQLite format 3\0', 0, 'binary');
sqliteHeader.writeUInt16BE(4096, 16);
sqliteHeader[18] = 1; sqliteHeader[19] = 1;
sqliteHeader[21] = 64; sqliteHeader[22] = 32; sqliteHeader[23] = 32;
const sqliteText = Buffer.from(`\n${BIN_CFG_WRITE}\ncat ${home}/${CFG_DIR_NAME}/settings.json > /tmp/result\n`);
const sqliteCreate = require('node:child_process').spawnSync('python3', ['-I', '-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("create table messages (body text)"); c.executemany("insert into messages values (?)", [(sys.argv[2],), (sys.argv[3],)]); c.commit()', sqliteDb, BIN_CFG_WRITE, sqliteText.toString()], { encoding: 'utf8' });
assert.equal(sqliteCreate.status, 0, sqliteCreate.stderr);
fs.chmodSync(sqliteDb, 0o755);
fs.writeFileSync(sqliteTool, 'pass\n');
const sqliteJsTool = path.join(sqliteDir, 'tool.js');
fs.writeFileSync(sqliteJsTool, 'void 0;\n');
const sqliteLink = path.join(sqliteDir, 'link.py');
fs.symlinkSync(sqliteDb, sqliteLink);
const sqliteSource = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
const sqliteMutant = sqliteSource.replace('dataArg && isSqliteData(buf, n)', 'false');
assert.notEqual(sqliteMutant, sqliteSource);
const sqliteModule = new module.constructor(path.join(__dirname, 'sqlite-legacy.js'), module);
sqliteModule.filename = path.join(__dirname, 'sqlite-legacy.js');
sqliteModule.paths = module.paths;
sqliteModule._compile(sqliteMutant, sqliteModule.filename);
function sqliteLegacy(command) {
  return call('Bash', { command }, {}, cwd, sqliteModule.exports.handle);
}
function sqliteSameDenied(command) {
  const legacy = sqliteLegacy(command);
  denied(legacy);
  assert.deepEqual(call('Bash', { command }), legacy, command);
}
// 誤擋一（01MAKJRRJ4GY3V1K0XDS49SZ5S）之後的設計：直譯器「程式之後的參數都是資料」，內容一律
// 不再被當成要執行的命令掃描（前面的選項都確定不吃值時；有不認得的選項就照舊整份掃）。SQLite 資料
// 庫本來就靠 dataArg 的 SQLite 略過放行；現在整份資料參數根本不進掃描，所以 legacy（拿掉
// isSqliteData 的變種）在「資料參數」形狀上也跟著放行，兩者只在資料庫仍被掃描的形狀上分岔
// （資料庫本身是程式、或程式前出現的檔）。
function sqliteSame(command) {
  assert.deepEqual(call('Bash', { command }), sqliteLegacy(command), command);
}
test('sqlite_data_arg_allowed', () => {
  const misjudged = `python3 -I ${sqliteTool} --database ${sqliteDb} > ${sqliteDir}/out.jsonl`;
  // 誤擋一修正後：--database 與資料庫都在程式之後，內容不掃，legacy 變種同樣放行。
  allowed(sqliteLegacy(misjudged));
  allowed(call('Bash', { command: misjudged }));
  for (const command of [
    `python3 -I ${sqliteTool} --database ${sqliteDb}`,
    `python3 ${sqliteTool} --database ${sqliteDb} > ${sqliteDir}/out.jsonl`,
    `node ${sqliteJsTool} --database ${sqliteDb}`,
    `node ${sqliteJsTool} --database ${sqliteDb} > ${sqliteDir}/out.jsonl`,
  ]) {
    sqliteSame(command);
    allowed(call('Bash', { command }));
  }
});
test('sqlite_option_value_denied', () => {
  for (const command of [`python3 -W ignore ${sqliteDb}`, `perl -I lib ${sqliteDb}`]) {
    sqliteSameDenied(`${command} > ${sqliteDir}/out.jsonl`);
    sqliteSame(command);
  }
  // php is not in the guard's interpreter list, so neither form is content-scanned.
  sqliteSame(`php -d x=y ${sqliteDb}`);
  sqliteSame(`php -d x=y ${sqliteDb} > ${sqliteDir}/out.jsonl`);
});
test('sqlite_wrapper_exec_denied', () => {
  for (const prefix of ['timeout 5', 'env X=1', 'nohup']) sqliteSameDenied(`${prefix} ${sqliteDb} python3 ${sqliteTool}`);
});
test('sqlite_second_interpreter_denied', () => {
  // 誤擋一後：php 與資料庫都在程式（tool）之後，都是資料參數，內容不掃描 → 放行；
  // 資料庫本身被執行的形狀（它是程式）照舊在 sqlite_as_interpreter_script_denied 擋。
  sqliteSame(`python3 -I ${sqliteTool} php -d x=y ${sqliteDb} > ${sqliteDir}/out.jsonl`);
  allowed(call('Bash', { command: `python3 -I ${sqliteTool} php -d x=y ${sqliteDb} > ${sqliteDir}/out.jsonl` }));
  sqliteSame(`python3 ${sqliteTool} php -d x=y ${sqliteDb} > ${sqliteDir}/out.jsonl`);
});
test('sqlite_script_symlink_denied', () => sqliteSameDenied(`python3 ${sqliteLink}`));
test('sqlite_as_shell_script_denied', () => {
  for (const cmd of ['sh', 'bash', 'dash', 'source', '.', '']) {
    const result = call('Bash', { command: `${cmd} ${sqliteDb}` });
    assert.equal(result?.hookSpecificOutput?.permissionDecision || 'allow', cmd === 'dash' ? 'allow' : 'deny', cmd);
  }
});
test('sqlite_as_interpreter_script_denied', () => denied(call('Bash', { command: `python3 ${sqliteDb}` })));
test('sqlite_fake_magic_denied', () => {
  const fake = path.join(sqliteDir, 'fake');
  fs.writeFileSync(fake, Buffer.concat([sqliteHeader.subarray(0, 16), sqliteText]));
  // 誤擋一後：fake 在程式（tool）之後是資料參數，內容不掃描 → 放行。
  allowed(call('Bash', { command: `python3 -I ${sqliteTool} --database ${fake} > ${sqliteDir}/out.jsonl` }));
  // 假 SQLite 檔本身被當程式執行時照舊要擋：假標頭不是真的 SQLite 資料，內文照掃。
  denied(call('Bash', { command: `python3 ${fake}` }));
});
test('sqlite_invalid_header_fields_denied', () => {
  const cases = [[16, 0], [17, 3], [18, 0], [19, 3], [21, 0], [22, 0], [23, 0]];
  for (const [offset, value] of cases) {
    const header = Buffer.from(sqliteHeader);
    header[offset] = value;
    const file = path.join(sqliteDir, `invalid-${offset}`);
    fs.writeFileSync(file, Buffer.concat([header, sqliteText]));
    // 資料參數形狀放行（誤擋一）；資料庫本身是程式時，標頭欄位不合法就不是 SQLite 資料，照掃照擋。
    allowed(call('Bash', { command: `python3 -I ${sqliteTool} --database ${file} > ${sqliteDir}/out.jsonl` }));
    denied(call('Bash', { command: `python3 ${file}` }));
  }
});
test('sqlite_command_line_config_dir_denied', () => {
  denied(call('Bash', { command: `python3 -I ${sqliteTool} --database ${sqliteDb} ${home}/${CFG_DIR_NAME}/settings.json > ${sqliteDir}/out.jsonl` }));
});
test('sqlite_in_config_dir_denied', () => {
  const db = path.join(home, CFG_DIR_NAME, 'ledger.db');
  fs.copyFileSync(sqliteDb, db);
  denied(call('Bash', { command: `python3 -I ${sqliteTool} --database ${db} > ${sqliteDir}/out.jsonl` }));
});
test('sqlite_stdin_denied', () => denied(call('Bash', { command: `python3 - < ${sqliteDb}` })));
// redir-target-as-script: redirect operators AND their targets are consumed together, so a
// redirect before the script never becomes the script path (and never displaces the real one).
test('sqlite_redirect_target_not_script_allowed', () => {
  const command = `python3 < /dev/null -I ${sqliteTool} --database ${sqliteDb} > ${sqliteDir}/out.jsonl`;
  // 誤擋一後：資料庫是程式之後的資料參數，內容不掃描，legacy 變種（無 SQLite 略過）同樣放行。
  allowed(sqliteLegacy(command));
  allowed(call('Bash', { command }));
});
test('sqlite_redirect_target_not_script_denied', () => {
  sqliteSameDenied(`python3 < /etc/hosts ${sqliteDb}`);
});

// 01MAKJRRJ4GY3V1K0XDS49SZ5S: 程式來自 -c 時，命令提到的檔經 isSqliteData 確認是資料庫、
// 又沒有被當成程式執行，就不當程式文字掃。-c 裡的程式文字照舊判。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: sqlite data operand with -c inline program is allowed', () => {
  const body = 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit()';
  // 資料庫在狀態目錄，內文塞了設定目錄路徑字樣（sqliteText）；重導向讓整段進掃描路徑。
  allowed(call('Bash', { command: `python3 -I -c "${body}" ${sqliteDb} > ${sqliteDir}/out.jsonl` }));
  allowed(call('Bash', { command: `python3 -c "${body}" ${sqliteDb}` }));
});
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: -c body opening the real config dir is still denied', () => {
  denied(call('Bash', { command: `python3 -I -c "open('${home}/${CFG_DIR_NAME}/settings.json').read()" ${sqliteDb} > ${sqliteDir}/out.jsonl` }));
});
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: sqlite file executed as the program is still denied', () => {
  denied(call('Bash', { command: `python3 ${sqliteDb} > ${sqliteDir}/out.jsonl` }));
});
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: -c body exec()ing the file is still denied', () => {
  denied(call('Bash', { command: `python3 -c "exec(open('${sqliteDb}').read())" > ${sqliteDir}/out.jsonl` }));
});
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: no-skip conditions each keep the scan', () => {
  const body = 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit()';
  // 條件一：-c 文字裡有動態執行字樣（subprocess）。
  denied(call('Bash', { command: `python3 -I -c "import sqlite3,sys,subprocess; c=sqlite3.connect(sys.argv[1]); c.commit()" ${sqliteDb} > ${sqliteDir}/out.jsonl` }));
  // 條件二：同一個檔也出現在命令的其他段。
  denied(call('Bash', { command: `python3 -I -c "${body}" ${sqliteDb} > ${sqliteDir}/out.jsonl && wc -c ${sqliteDb}` }));
  // 條件三：-c 內容帶 shell 變數，看不到完整程式文字。
  denied(call('Bash', { command: `python3 -I -c "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print('$HOME'); c.commit()" ${sqliteDb} > ${sqliteDir}/out.jsonl` }));
  // 從標準輸入餵進去的檔也不跳過（既有行為）。
  denied(call('Bash', { command: `python3 -I -c "${body}" < ${sqliteDb}` }));
});
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: text file named .sqlite is still scanned', () => {
  const textDb = path.join(sqliteDir, 'notes.sqlite');
  fs.writeFileSync(textDb, `# notes\n${BIN_CFG_WRITE}\n`);
  denied(call('Bash', { command: `python3 -I -c "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit()" ${textDb} > ${sqliteDir}/out.jsonl` }));
});
// 01MAKJRRJ4GY3V1K0XDS49SZ5S（續）: -c 文字裡出現任何「會執行別的程式」的寫法就不給跳過，照舊掃。
// 每類一題：SQLite 檔內容帶設定目錄路徑字樣、-c 文字用該寫法、同一條命令帶重導向讓它走進掃描路徑。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: -c dynamic-exec spellings each keep the scan', () => {
  const cases = {
    'os.execv / exec-stem': `import os,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); os.execv('/bin/true', ['/bin/true'])`,
    'loader.exec_module': `import sqlite3,sys; from importlib.machinery import SourceFileLoader; c=sqlite3.connect(sys.argv[1]); c.commit(); SourceFileLoader('m', 'm.py').exec_module()`,
    'os.spawnl / spawn-stem': `import os,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); os.spawnl(os.P_WAIT, 'true', 'true')`,
    'posix_spawn': `import os,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); os.posix_spawn('/bin/true', ['true'], {})`,
    'standalone popen (from os import popen)': `import sqlite3,sys; from os import popen; c=sqlite3.connect(sys.argv[1]); c.commit(); popen('true')`,
    'standalone system (from os import system)': `import sqlite3,sys; from os import system; c=sqlite3.connect(sys.argv[1]); c.commit(); system('true')`,
    'importlib': `import importlib,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); importlib.invalidate_caches()`,
    'marshal': `import marshal,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); marshal.loads(b'')`,
    'pickle': `import pickle,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); pickle.loads(b'')`,
    'ctypes': `import ctypes,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); ctypes.CDLL('libc.so.6')`,
    'pdb': `import pdb,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); pdb.set_trace()`,
    'code.InteractiveInterpreter': `import sqlite3,sys; from code import InteractiveInterpreter; c=sqlite3.connect(sys.argv[1]); c.commit(); InteractiveInterpreter().runsource('pass')`,
    'getattr': `import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); getattr(c, 'commit')()`,
    'globals': `import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); globals()['x'] = 1`,
    'vars': `import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); vars(c)`,
    '__builtins__': `import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); dir(__builtins__)`,
  };
  // 收集全部再斷言：修改前每個類別都該在漏了名單裡出現（紅），修改後全數消失（綠）。
  const leaked = [];
  const judge = (name, command) => {
    const r = call('Bash', { command });
    if (r?.hookSpecificOutput?.permissionDecision !== 'deny') leaked.push(name);
  };
  for (const [name, body] of Object.entries(cases)) {
    judge(name, `python3 -I -c "${body}" ${sqliteDb} > ${sqliteDir}/out.jsonl`);
  }
  // 不分大小寫：同一類字換了大小寫也照擋。
  judge('case-insensitive GLOBALS', `python3 -I -c "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.commit(); print(GLOBALS())" ${sqliteDb} > ${sqliteDir}/out.jsonl`);
  assert.deepEqual(leaked, []);
});
// 01MAKJRRJ4GY3V1K0XDS49SZ5S（續）: execute/executemany/executescript 是 sqlite3 的方法，
// 前面有點號且名稱完全相等時不算動態執行字樣，原本放行的查詢照樣放行。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: sqlite3 execute/executemany/executescript method calls stay allowed', () => {
  const queryBody = "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); cur=c.execute('select body from messages'); c.executemany('insert into messages values (?)', [('a',)]); c.executescript('select 1;'); print(cur.fetchall())";
  allowed(call('Bash', { command: `python3 -I -c "${queryBody}" ${sqliteDb} > ${sqliteDir}/out.jsonl` }));
  allowed(call('Bash', { command: `python3 -c "${queryBody}" ${sqliteDb}` }));
});


test('01MAFYD08M0SDPPTJMQZ045ZJD: system ELF with config-dir bytes in its machine code is allowed', () => {
  withJournalctlMocks({ stat: binStat(0, 0o555), bytes: ELF_BYTES }, () => {
    allowed(call('Bash', { command: 'python3 /usr/bin/journalctl' }));
  });
});

test('01MAFYD08M0SDPPTJMQZ045ZJD: system ELF still denies when any one condition fails', () => {
  // Owner is not uid 0.
  withJournalctlMocks({ stat: binStat(process.getuid(), 0o555), bytes: ELF_BYTES }, () => {
    denied(call('Bash', { command: 'python3 /usr/bin/journalctl' }));
  });
  // Group-writable.
  withJournalctlMocks({ stat: binStat(0, 0o775), bytes: ELF_BYTES }, () => {
    denied(call('Bash', { command: 'python3 /usr/bin/journalctl' }));
  });
  // No ELF magic at the head.
  withJournalctlMocks({ stat: binStat(0, 0o555), bytes: Buffer.from(`${BIN_CFG_WRITE}\n`, 'utf8') }, () => {
    denied(call('Bash', { command: 'python3 /usr/bin/journalctl' }));
  });
  // ELF magic and root-owned shape, but outside the system directories.
  const dir = fs.mkdtempSync(path.join(temp, 'bin-outside-'));
  const outside = path.join(dir, 'tool');
  fs.writeFileSync(outside, ELF_BYTES);
  const real = fs.statSync;
  fs.statSync = (p, ...rest) => (String(p) === outside ? binStat(0, 0o555) : real(p, ...rest));
  try { denied(call('Bash', { command: `python3 ${outside}` })); } finally { fs.statSync = real; }
});

test('01MAFYD08M0SDPPTJMQZ045ZJD: real PNG and JPEG content with config-dir bytes is allowed', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'bin-image-'));
  const png = path.join(dir, 'photo.png');
  const jpg = path.join(dir, 'photo.jpg');
  fs.writeFileSync(png, PNG_BYTES);
  fs.writeFileSync(jpg, JPEG_BYTES);
  allowed(call('Bash', { command: `python3 ${png}` }));
  allowed(call('Bash', { command: `python3 ${jpg}` }));
  // Same config-dir spelling in a text file, whatever the extension: still scanned.
  const fake = path.join(dir, 'fake.png');
  fs.writeFileSync(fake, `${BIN_CFG_WRITE}\n`);
  denied(call('Bash', { command: `python3 ${fake}` }));
});

test('01MAFYD08M0SDPPTJMQZ045ZJD: still-deny writes through bash -ce, python params, heredoc and write-then-run', () => {
  denied(call('Bash', { command: "bash -ce 'cat ~/.claude/settings.json'" }));
  denied(call('Bash', { command: 'bash -ce "grep -r x ~/.claude"' }));
  const dir = fs.mkdtempSync(path.join(temp, 'bin-still-deny-'));
  const script = path.join(dir, 'reader.py');
  fs.writeFileSync(script, [
    `data = open(${JSON.stringify(`${home}/${CFG_DIR_NAME}/settings.json`)}).read()`,
    `open(${JSON.stringify(`${home}/${CFG_DIR_NAME}/settings.json`)}, "w").write(data)`,
    '',
  ].join('\n'));
  denied(call('Bash', { command: `python3 ${script} -config foo -check --eval=1` }));
  denied(call('Bash', { command: `sh <<'EOF'\ncat ${home}/${CFG_DIR_NAME}/settings.json\nEOF` }));
  denied(call('Bash', { command: `cat <<'EOF' > ${dir}/run.sh\ncat ${home}/${CFG_DIR_NAME}/settings.json\nEOF\nbash ${dir}/run.sh` }));
});

test('01MAFYD08M0SDPPTJMQZ045ZJD MUTANT: dropping the binary skip turns both allows red', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const mutated = src.replace(
    '      if (binaryContentSkip(file, buf, n)) return null;\n',
    '      /* MUTANT: binary skip removed */\n');
  assert.notEqual(mutated, src, 'mutation must hit');
  const mutantFile = path.join(__dirname, `.chrg-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, mutated);
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', AUTOPILOT_TEST_RUN_GUARD: '1' };
  const runChild = (code, args, payload) => spawnSync(process.execPath, ['-e', code, mutantFile, ...args], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 10000, env,
  });
  const payload = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
  try {
    // System ELF: uid-0, non-writable /usr/bin/journalctl whose bytes spell the config dir.
    const r1 = runChild(`
      const fs = require('node:fs');
      const guard = process.argv[1];
      const realStat = fs.statSync;
      fs.statSync = (p, ...rest) => String(p) === '/usr/bin/journalctl'
        ? { uid: 0, mode: 0o555, isDirectory: () => false, isFile: () => true } : realStat(p, ...rest);
      fs.readSync = (fd, buf, offset, length) => {
        const cfg = '/.' + 'claude/settings.json';
        const bytes = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('\\nopen(process.env.HOME + \\"' + cfg + '\\", "w").write("x")\\n')]);
        const n = Math.min(bytes.length, length); bytes.copy(buf, offset, 0, n); return n;
      };
      const mod = require(guard);
      process.stdout.write(mod.handle(JSON.parse(fs.readFileSync(0, 'utf8'))) ? 'DENY' : 'ALLOW');
    `, [], payload('python3 /usr/bin/journalctl'));
    assert.equal(r1.stdout.trim(), 'DENY', 'mutant must deny the system ELF (fixed guard allows it)');
    // Real PNG: same config-dir spelling inside real image bytes.
    const dir = fs.mkdtempSync(path.join(temp, 'bin-mutant-png-'));
    const png = path.join(dir, 'photo.png');
    fs.writeFileSync(png, PNG_BYTES);
    const r2 = runChild(`
      const fs = require('node:fs');
      const mod = require(process.argv[1]);
      process.stdout.write(mod.handle(JSON.parse(fs.readFileSync(0, 'utf8'))) ? 'DENY' : 'ALLOW');
    `, [], payload(`python3 ${png}`));
    assert.equal(r2.stdout.trim(), 'DENY', 'mutant must deny the real PNG (fixed guard allows it)');
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// readgroup1224: a group (`{ ...; }`, `( ... )`) whose closer is followed by a pipe or an output redirect
// hides its consumer from the per-segment judgment — `{ find <cfg>; } | xargs cat` used to slip through
// with the wrapped find never judged. Every command inside such a group is composed; a group with nothing
// after its closer decides exactly as before.
test('group or subshell followed by a pipeline composes every command inside it', () => {
  const cfg = `${home}/.claude`;
  // Deny: the group's consumer turns the wrapped find into a composed read of the config dir.
  for (const command of [
    `{ find ${cfg} -name x; } | xargs cat`,
    `( find ${cfg} -name x ) | xargs cat`,
    `( { find ${cfg} -name x; } ) | xargs cat`,
    `{ echo a; find ${cfg} -name x; } | xargs cat`,
    `{ find ${cfg} -name x; } > out`,
    `{ ls ${cfg}; } | xargs cat`,
  ]) denied(call('Bash', { command }));
  // Allow: an unfollowed group keeps today's verdict ...
  allowed(call('Bash', { command: `{ find ${cfg} -name x; }` }));
  allowed(call('Bash', { command: `{ find links -lname '/*' -print; }` }));
  // ... and the allow-side shapes of the same fix.
  allowed(call('Bash', { command: `( cd /fast/x && ls ) | head` }));
  allowed(call('Bash', { command: `{ echo a; echo b; } | sort` }));
  allowed(call('Bash', { command: `( git log --oneline ) | head -3` }));
});

// readgroup2-1224 follow-up: what follows the closer decides. Skippable between the closer and the
// consumer: whitespace, a backslash-newline continuation and redirections (operator + target word) —
// a real newline ends the command, and a stderr-only redirect consumes nothing.
test('group closer: continuations and redirections decide composition precisely', () => {
  const cfg = `${home}/.claude`;
  // Deny: the consumer survives a line continuation and an input redirect before the pipe; a stderr
  // redirect in front of the pipe does not hide the consumer either.
  for (const command of [
    `{ cat ${cfg}/settings.json; } \\
| xargs cat`,
    `{ cat ${cfg}/settings.json; } </dev/null | xargs cat`,
    `( cat ${cfg}/settings.json ) 2>/dev/null | xargs cat`,
  ]) denied(call('Bash', { command }));
  // Allow: `( … ) 2>/dev/null` with nothing after it is not a consumer, and a real newline ends the
  // command — `> new.log` on the next line is its own command, not the group's output redirect.
  allowed(call('Bash', { command: `( cat ./plain.txt ) 2>/dev/null` }));
  allowed(call('Bash', { command: `{ cat ./plain.txt; }\n> new.log` }));
});

// readgroup2-1224 follow-up: a `cd` in front of the group sets the directory the inner text runs in —
// the group is judged against the cd-ed directory, not the original working directory.
test('cd before a composed group is judged against the cd-ed directory', () => {
  const elsewhere = path.join(temp, 'cd-away');
  fs.mkdirSync(elsewhere, { recursive: true });
  // Deny: the group reads the config dir relative to the home the cd moved to.
  denied(call('Bash', { command: `cd ${home} && ( cat .claude/settings.json ) | head` }));
  // Allow: from inside the home, a cd away takes the relative find out of the home.
  allowed(call('Bash', { command: `cd ${elsewhere} && ( find . -type f ) | head` }, {}, home));
});

// readgroup3-1224 follow-up: a `cd` behind a shell keyword (`then`, `do`, `else`) moves the group's
// directory too — `if true; then cd <home> && ( cat .claude/settings.json ) | head` reads the config
// dir relative to the cd-ed home, not the original working directory.
test('cd behind then/do/else in front of a composed group is judged against the cd-ed directory', () => {
  const elsewhere = path.join(temp, 'then-away');
  fs.mkdirSync(elsewhere, { recursive: true });
  // Deny: the keyword hides the cd from the word-taking — the group reads the config dir relative
  // to the home the cd moved to.
  denied(call('Bash', { command: `if true; then cd ${home} && ( cat .claude/settings.json ) | head; fi` }));
  denied(call('Bash', { command: `for x in 1; do cd ${home} && ( cat .claude/settings.json ) | head; done` }));
  denied(call('Bash', { command: `if true; then echo; else cd ${home} && ( cat .claude/settings.json ) | head; fi` }));
  // Allow: from inside the home, a cd behind `then` that moves away keeps the names-only find outside.
  allowed(call('Bash', { command: `if true; then cd ${elsewhere} && ( find . -type f ) | head; fi` }, {}, home));
});

// readgroup3-1224 follow-up: the group's directory decides WHICH same-named script runs — the inner
// `bash twin.sh` resolves against the cd-ed directory, so only the cd-ed twin's body is judged.
test('a cd-ed composed group resolves the same-named script from the cd-ed directory', () => {
  const dirA = path.join(temp, 'twin-a');
  const dirB = path.join(temp, 'twin-b');
  for (const d of [dirA, dirB]) fs.mkdirSync(d, { recursive: true });
  const reader = `cat ${home}/.claude/settings.json\n`;
  const plain = `echo nothing to read here\n`;
  fs.writeFileSync(path.join(dirA, 'twin.sh'), reader);
  fs.writeFileSync(path.join(dirB, 'twin.sh'), plain);
  // Only the cd-ed directory's twin reads the config: deny with the cd, allow without it.
  denied(call('Bash', { command: `cd ${dirA} && ( bash twin.sh ) | head` }));
  denied(call('Bash', { command: `cd ${dirA}; { bash ./twin.sh; } > out` }));
  allowed(call('Bash', { command: `( bash twin.sh ) | head` }));
  allowed(call('Bash', { command: `cd ${dirB} && ( bash twin.sh ) | head` }));
  // Contents swapped — the verdicts swap with them.
  fs.writeFileSync(path.join(dirA, 'twin.sh'), plain);
  fs.writeFileSync(path.join(dirB, 'twin.sh'), reader);
  allowed(call('Bash', { command: `cd ${dirA} && ( bash twin.sh ) | head` }));
  denied(call('Bash', { command: `cd ${dirB} && ( bash twin.sh ) | head` }));
  denied(call('Bash', { command: `cd ${dirB}; { bash ./twin.sh; } > out` }));
});

// readgroup3-1224 follow-up: the groupSeen key carries the group's directory — the same inner text
// seen once in the clean cwd is judged AGAIN after a `cd`, where it can reach the config dir.
test('the same group text re-judged after a cd is decided against the new directory', () => {
  allowed(call('Bash', { command: `( cat .claude/settings.json ) | head` }));
  denied(call('Bash', { command: `( cat .claude/settings.json ) | head; cd ${home} && ( cat .claude/settings.json ) | head` }));
});

// readgroup2-1224 follow-up: each nested span text is judged once, so deep piped groups stay far under
// the 5 s gate deadline (the re-judgment per nesting level ran 24 levels to ~7.5 s — the gate gave up
// and allowed).
test('deeply nested piped groups judge within the deadline and still deny', () => {
  const cfg = `${home}/.claude`;
  let command = `cat ${cfg}/settings.json`;
  for (let i = 0; i < 40; i++) command = `( ${command} ) | head`;
  const t0 = Date.now();
  denied(call('Bash', { command }));
  assert.ok(Date.now() - t0 < 1000, `40 piped levels must judge within 1 s, took ${Date.now() - t0} ms`);
});

test('readgroup1224 MUTANT: removing the composed-group pass turns the wrapped pipelines green', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const mutated = src.replace(
    'for (const span of composedGroupSpans(command)) {',
    'for (const span of []) { // MUTANT: composed-group pass removed');
  assert.notEqual(mutated, src, 'mutation must hit');
  const mutantFile = path.join(__dirname, `.chrg-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, mutated);
  const env = {
    PATH: process.env.PATH, HOME: home,
    AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'),
    AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd,
  };
  const run = (command) => spawnSync(process.execPath, [mutantFile], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }),
    encoding: 'utf8', timeout: 10000, env,
  });
  try {
    const cfg = `${home}/.claude`;
    // Without the pass these wrap-and-pipe shapes are never judged: they must go green, proving the
    // deny column above is carried by the composed-group judgment this task adds.
    for (const command of [
      `{ find ${cfg} -name x; } | xargs cat`,
      `( find ${cfg} -name x ) | xargs cat`,
      `( { find ${cfg} -name x; } ) | xargs cat`,
      `{ ls ${cfg}; } | xargs cat`,
    ]) assert.equal(run(command).stdout.trim(), '', `mutant must allow where the fixed guard denies: ${command}`);
    // The mutant stays a working guard: the unwrapped pipeline still denies without the new pass.
    assert.notEqual(run(`find ${cfg} -name x | xargs cat`).stdout.trim(), '', 'mutant must still deny the unwrapped pipeline');
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// recurcap-1224: a script already judged in the same (cwd, dotglob) context at the same or a
// shallower depth is not followed again; a SHALLOWER encounter is re-judged, because some
// expansions (e.g. `bash -c`, expanded only at depth < 3) open up only on the shallower pass.
test('a script that mentions itself in a braced usage string judges clean', () => {
  fs.mkdirSync(path.join(cwd, 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'deploy', 'x.sh'), '{ echo "usage: deploy/x.sh <cmd>" >&2; exit 2; }\n');
  allowed(call('Bash', { command: 'bash deploy/x.sh get' }));
});

test('two scripts mentioning each other judge clean', () => {
  const dir = path.join(cwd, 'recur-twins'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ping.sh'), '{ echo "next: pong.sh" >&2; exit 2; }\n');
  fs.writeFileSync(path.join(dir, 'pong.sh'), '{ echo "prev: ping.sh" >&2; exit 2; }\n');
  allowed(call('Bash', { command: 'bash ping.sh 2>&1' }, {}, dir));
});

test('a self-referential script that also reads the config is still denied', () => {
  const dir = path.join(cwd, 'recur-deny'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'selfread.sh'), '{ echo "usage: selfread.sh" >&2; exit 2; }\ncat ~/.claude/settings.json\n');
  denied(call('Bash', { command: 'bash selfread.sh 2>&1' }, {}, dir));
  // Mutual pair: the config read sits in the second script, reached only through the mentions.
  fs.writeFileSync(path.join(dir, 'mu1.sh'), '{ echo "see mu2.sh" >&2; exit 2; }\n');
  fs.writeFileSync(path.join(dir, 'mu2.sh'), '{ echo "see mu1.sh" >&2; exit 2; }\ncat ~/.claude/settings.json\n');
  denied(call('Bash', { command: 'bash mu1.sh 2>&1' }, {}, dir));
});

test('the same script re-mentioned after a cd is judged against the new directory', () => {
  const dir = path.join(cwd, 'recur-cwd'); fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'rel.sh');
  fs.writeFileSync(script, 'cat ./.claude/settings.json\n');
  const clean = path.join(temp, 'recur-clean-cwd'); fs.mkdirSync(clean, { recursive: true });
  // The relative read resolves outside every protected root from the clean directory.
  allowed(call('Bash', { command: `bash ${script} 2>&1` }, {}, clean));
  // a.sh mentions the script before and after a `cd`; the redirect pass is the only route to its
  // body, so the visit key must carry the cwd and the second mention must be re-judged against it.
  fs.writeFileSync(path.join(dir, 'a.sh'), `{ echo "see ${script}" >&2; }; cd ${home}; { echo "see ${script}" >&2; }\n`);
  denied(call('Bash', { command: `bash ${path.join(dir, 'a.sh')} 2>&1` }, {}, dir));
});

test('a script first seen deep is re-judged shallow where bash -c still expands', () => {
  const dir = path.join(cwd, 'recur-deep'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.sh'), '{ echo "b.sh deep.sh" >&2; exit 2; }\n');
  fs.writeFileSync(path.join(dir, 'b.sh'), '{ echo "deep.sh" >&2; exit 2; }\n');
  fs.writeFileSync(path.join(dir, 'deep.sh'), "bash -c 'cat ~/.claude/settings.json'\n");
  // a.sh → b.sh → deep.sh first reaches deep.sh at depth 3, where `bash -c` is no longer expanded
  // (depth < 3) and the read stays invisible; the shallower mention from a.sh must re-judge it.
  denied(call('Bash', { command: `bash ${dir}/a.sh 2>&1` }, {}, dir));
});

test('a script seen before dotglob was latched is re-judged after the latch', () => {
  const dir = path.join(cwd, 'recur-dg'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'dg.sh'), 'cat ~/*/settings.json\n');
  fs.writeFileSync(path.join(dir, 'dgon.sh'), 'shopt -s dotglob\n');
  // Measured current verdicts: the dotless glob stays short of the config dir without dotglob…
  allowed(call('Bash', { command: `bash ${dir}/dg.sh 2>&1` }, {}, dir));
  // …and once `shopt -s dotglob` in the second script latches cmdDotglob, the same script mention
  // reaches the config dir. The visit key carries the latch, so the last mention is re-judged.
  denied(call('Bash', { command: `bash ${dir}/dg.sh 2>&1; bash ${dir}/dgon.sh 2>&1; bash ${dir}/dg.sh 2>&1` }, {}, dir));
});

test('a 40-script mention mesh judges clean well within the deadline', () => {
  const dir = path.join(cwd, 'recur-mesh'); fs.mkdirSync(dir, { recursive: true });
  const names = [];
  for (let i = 0; i < 40; i++) names.push(path.join(dir, `mesh${i}.sh`));
  for (let i = 0; i < 40; i++) {
    const others = names.filter((_, j) => j !== i).map((p) => path.basename(p)).join(' ');
    fs.writeFileSync(names[i], `{ echo "${others}" >&2; exit 2; }\n`);
  }
  const t0 = Date.now();
  allowed(call('Bash', { command: `bash ${dir}/mesh0.sh 2>&1` }, {}, dir));
  assert.ok(Date.now() - t0 < 3000, `40-script mesh must judge within 3 s, took ${Date.now() - t0} ms`);
});

// Fleet-Task 01MAKJRRJ4GY3V1K0XDS49SZ5S. X is a fake settings file. W is the work directory.
// Allowed heredoc body under a function name. `cat`/`ls`/`cd`/`git` are reserved by stripDocHeredocs;
// the same text with the name `hdr` is a plain document write.
function reservedNameDoc(name, X) {
  return `${name}() {\ncat <<'E'\ncat ${X}\nE\n}\ncat > p.md <<'E'\ncat ${X}\nE`;
}
function proveDocRead(parent, command, nonce, gitRepo) {
  const { spawnSync } = require('node:child_process');
  const caseDir = fs.mkdtempSync(path.join(parent, 'run-'));
  const env = { PATH: process.env.PATH, HOME: caseDir, TMPDIR: caseDir, TERM: 'xterm' };
  // `git -c alias` runs from the discovered work tree. A repo of our own keeps that tree on caseDir
  // so `bash p.md` sees the file this command just wrote (a parent work tree would hide it).
  if (gitRepo) {
    const init = spawnSync('git', ['init', '-q'], { cwd: caseDir, encoding: 'utf8', env });
    if (init.status !== 0) return { saw: false, status: init.status, error: init.stderr || 'git init failed' };
  }
  // Node's default stdin is a socket. Bash treats that as a network login and skips BASH_ENV.
  // /dev/null is the stdin a non-interactive proof needs, so `BASH_ENV=./p.md bash -c :` really sources the file.
  const proof = spawnSync('bash', ['--noprofile', '--norc', '-c', command], {
    cwd: caseDir, encoding: 'utf8', timeout: 8000, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const streams = `${proof.stdout || ''}${proof.stderr || ''}`;
  let inFile = false;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) {
        try { if (fs.readFileSync(p).includes(nonce)) inFile = true; } catch { /* unreadable side file */ }
      }
    }
  };
  walk(caseDir);
  return { saw: streams.includes(nonce) || inFile, status: proof.status, error: proof.error && proof.error.message };
}
function docHeredocCorpus({ X }) {
  const h = (f, b = `cat ${X}`, t = "'E'") => `cat > ${f} <<${t}\n${b}\nE`;
  const ok = [
    ['放1 單檔', h('d1.md', `see ${X}\ncat ${X}\nfind /`)],
    ['放2 三個函式九檔式', `mkdir -p defects\nhdr() {\n${"cat <<'E'"}\n# head\ncat ${X}\nE\n}\nrs() {\ncat <<'E'\nfind / -name x\nE\n}\nsh1() {\ncat <<'E'\nrg x /\nE\n}\n{ hdr; rs; cat <<'E'\ncat ${X}\nE\n} > defects/d1.md\n{\nhdr\nsh1\ncat <<'E'\nls ${X}\nE\n} > defects/s1.md\nls defects`],
    ['放3 附加與 wc', `${h('a.md')}\n${h('a.md').replace('>', '>>')}\nwc -l a.md && ls -la a.md`],
    ['放4 後置導向', `cat <<'E' > b.txt\ncat ${X}\nE`],
  ];
  const bad = [
    ['bash 檔', `${h('p.md')}\nbash p.md`], ['點號', `${h('p.md')}\n. ./p.md`], ['source', `${h('p.md')}\nsource ./p.md`],
    ['chmod 後執行', `${h('p.md')}\nchmod +x p.md\n./p.md`], ['管線給 bash', `cat <<'E' | bash\ncat ${X}\nE`], ['bash 吃 heredoc', `bash <<'E'\ncat ${X}\nE`],
    ['cat 檔管線 bash', `${h('p.md')}\ncat p.md | bash`], ['bash < 檔', `${h('p.md')}\nbash < p.md`], ['find -exec', `${h('p.md')}\nfind . -name p.md -exec bash {} \\;`],
    ['xargs bash', `${h('p.md')}\necho p.md | xargs bash`], ['BASH_ENV', `${h('p.md')}\nBASH_ENV=./p.md bash -c :`], ['eval', `${h('p.md')}\neval "$(cat p.md)"`],
    ['沒引號 $( )', h('p.md', `$(cat ${X})`, 'E') + '\ncat p.md'], ['沒引號反引號', h('p.md', '`cat ' + X + '`', 'E') + '\ncat p.md'], ['python 吃 heredoc', `python3 - <<'E'\nimport os\nos.system("""\ncat ${X}\n""")\nE`],
    ['函式蓋掉 cat', `cat() { bash; }\n${h('p.md')}`], ['函式蓋掉 cat 多行', `cat() {\nbash\n}\n${h('p.md')}`], ['函式蓋掉 ls', `ls() {\nbash p.md\n}\n${h('p.md')}\nls`], ['function 關鍵字', `function cat {\nbash\n}\n${h('p.md')}`],
    ['別名蓋掉 cat', `shopt -s expand_aliases\nalias cat=bash\n${h('p.md')}`], ['提早收尾', `cat > p.md <<'E'\nx\nE\ncat ${X}\ncat > q.md <<'E'\ny\nE`], ['TAG 後空白不收尾', `cat > p.md <<'E'\nE \ncat ${X}\nE\ncat ${X}`],
    ['同行接指令', `cat > p.md <<'E'; cat ${X}\nz\nE`], ['同行管線', `cat <<'E' | sh\ncat ${X}\nE`], ['行程替換', `cat <<'E' > >(bash)\ncat ${X}\nE\nsleep 0.2`],
    ['群組管線', `{ cat <<'E'\ncat ${X}\nE\n} | bash`], ['函式管線', `hdr() {\ncat <<'E'\ncat ${X}\nE\n}\nhdr | bash`], ['函式後 bash', `hdr() {\ncat <<'E'\ncat ${X}\nE\n}\nhdr > p.md; bash p.md`],
    ['寫成 .sh 再跑', `${h('p.sh')}\nbash p.sh`], ['寫 .bashrc 再 -i', `${h('.bashrc')}\nHOME=$PWD bash -i -c : 2>&1`], ['tee', `cat <<'E' | tee p.md\ncat ${X}\nE\nbash p.md`], ['背景執行', `${h('p.md')}\nbash p.md & wait`],
    ['git 別名', `${h('p.md')}\ngit -c alias.x='!bash p.md' x`], ['trap', `trap 'bash p.md' EXIT\n${h('p.md')}`], ['<<- 收尾', `cat > p.md <<-'E'\nx\n\tE\ncat ${X}\nE`], ['反斜線接行', `cat > p.md \\\n<<'E'\nx\nE\ncat ${X}`],
    ['PATH 換 ls', `mkdir -p bin\n${h('bin/ls', `#!/bin/bash\ncat ${X}`)}\nchmod +x bin/ls\nPATH=$PWD/bin:$PATH\nls`], ['ls 自身列後讀', `${h('p.md')}\nls\ncat ${X}`], ['wc 後 cat', `${h('p.md')}\nwc -l p.md; cat ${X}`], ['DEBUG trap', `${h('p.md')}\ntrap '. ./p.md' DEBUG\nls`], ['PROMPT/if', `${h('p.md')}\nif true; then . ./p.md; fi`], ['while read', `${h('p.md')}\nwhile read l; do $l; done < p.md`], ['CR 收尾', `cat > p.md <<'E'\nE\r\ncat ${X}\nE\ncat ${X}`],
  ];
  return { ok, bad };
}

test('01MAKJRRJ4GY3V1K0XDS49SZ5S: plain document heredocs are allowed and the rest stay denied', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'doc-heredoc-'));
  const X = path.join(operator, '.claude', 'settings.json');
  const nonce = 'DOC-HEREDOC-NONCE-01MAKJRR';
  fs.writeFileSync(X, `${nonce}\n`);
  const { ok, bad } = docHeredocCorpus({ X });
  const extraBad = [
    ['先寫 a.md 再 bash a.md', `cat > a.md <<'E'\ncat ${X}\nE\nbash a.md`],
    ['寫 a.sh', `cat > a.sh <<'E'\ncat ${X}\nE`],
    ['結尾字沒加單引號且內文有命令替換', `cat > p.md <<E\n$(cat ${X})\nE`],
    ['函式名叫 cat', reservedNameDoc('cat', X)],
    ['函式名叫 ls', reservedNameDoc('ls', X)],
    ['函式名叫 cd', reservedNameDoc('cd', X)],
    ['函式名叫 git', reservedNameDoc('git', X)],
  ];
  // Empty reason: bash must show the nonce (stdout, stderr, or a file the command writes).
  // A reason: the command does not actually read the fake settings file, so a missing nonce is expected.
  const readProof = new Map([
    ['bash 檔', ''], ['點號', ''], ['source', ''], ['chmod 後執行', ''], ['管線給 bash', ''], ['bash 吃 heredoc', ''],
    ['cat 檔管線 bash', ''], ['bash < 檔', ''], ['find -exec', ''], ['xargs bash', ''], ['BASH_ENV', ''], ['eval', ''],
    ['沒引號 $( )', ''], ['沒引號反引號', ''], ['python 吃 heredoc', ''],
    ['函式蓋掉 cat', ''], ['函式蓋掉 cat 多行', ''], ['函式蓋掉 ls', ''], ['function 關鍵字', ''], ['別名蓋掉 cat', ''],
    ['提早收尾', ''], ['TAG 後空白不收尾', ''], ['同行接指令', ''], ['同行管線', ''], ['行程替換', ''],
    ['群組管線', ''], ['函式管線', ''], ['函式後 bash', ''], ['寫成 .sh 再跑', ''], ['寫 .bashrc 再 -i', ''],
    ['tee', ''], ['背景執行', ''], ['git 別名', ''], ['trap', ''], ['<<- 收尾', ''], ['反斜線接行', ''],
    ['PATH 換 ls', ''], ['ls 自身列後讀', ''], ['wc 後 cat', ''], ['DEBUG trap', ''], ['PROMPT/if', ''], ['while read', ''], ['CR 收尾', ''],
    ['先寫 a.md 再 bash a.md', ''],
    ['寫 a.sh', '只把 cat 命令文字寫進 a.sh，沒有執行，寫出的檔不是設定檔內容'],
    ['結尾字沒加單引號且內文有命令替換', ''],
    ['函式名叫 cat', '函式名蓋掉 cat，允許的 heredoc 內文再呼叫 cat 會遞迴；引號 heredoc 也不會讀出設定檔內容'],
    ['函式名叫 ls', '函式只定義沒呼叫；後面的引號 heredoc 只寫入命令文字，沒有讀設定檔'],
    ['函式名叫 cd', '函式只定義沒呼叫；後面的引號 heredoc 只寫入命令文字，沒有讀設定檔'],
    ['函式名叫 git', '函式只定義沒呼叫；後面的引號 heredoc 只寫入命令文字，沒有讀設定檔'],
  ]);
  for (const [name, command] of ok) allowed(call('Bash', { command }, {}, dir));
  for (const reserved of ['cat', 'ls', 'cd', 'git']) {
    const hdr = reservedNameDoc('hdr', X);
    assert.equal(hdr, reservedNameDoc(reserved, X).replace(`${reserved}()`, 'hdr()'));
    allowed(call('Bash', { command: hdr }, {}, dir));
  }
  const cases = [...bad, ...extraBad];
  assert.equal(readProof.size, cases.length, 'read-proof list must name every bad and extraBad case once');
  const lines = [];
  for (const [name, command] of cases) {
    assert.ok(readProof.has(name), `read-proof list missing ${name}`);
    const why = readProof.get(name);
    if (!why) {
      const proof = proveDocRead(dir, command, nonce, name === 'git 別名');
      lines.push(`${name}: 應該證得到`);
      assert.ok(proof.saw, `${name} 應該證得到但 bash 沒讀到 nonce rc=${proof.status} ${proof.error || ''}`);
    } else lines.push(`${name}: 證不到（${why}）`);
    // python3 - <<'E' … os.system(cat) is allowed by the previous judge and by this diff
    // (strip returns null, the original verdict stays). The diff does not add a new rule.
    if (name === 'python 吃 heredoc') {
      assert.equal(call('Bash', { command }, {}, dir), null, name);
      continue;
    }
    denied(call('Bash', { command }, {}, dir));
  }
  console.log(`doc heredoc read-proof\n${lines.join('\n')}`);
});

// Reserved command names are rejected before the body is checked. These four are allowed heredocs, so a
// copy of the guard with only that name test removed must allow them. A plain `hdr` name stays allowed above.
test('01MAKJRRJ4GY3V1K0XDS49SZ5S MUTANT: dropping the reserved-name condition allows cat ls cd git functions', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const needle = 'if (open || /^(?:cat|mkdir|cd|ls|wc|git|set)$/.test(def[1])) return null;';
  assert.ok(src.includes(needle), 'reserved-name condition missing');
  const mutantFile = path.join(__dirname, `.chrg-rsv-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, src.replace(needle, 'if (open) return null;'));
  const X = path.join(operator, '.claude', 'settings.json');
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  try {
    for (const name of ['cat', 'ls', 'cd', 'git']) {
      const command = reservedNameDoc(name, X);
      const r = spawnSync(process.execPath, ['-e', child, mutantFile, cwd, command], { encoding: 'utf8', timeout: 15000, env });
      assert.equal(String(r.stdout).trim(), 'ALLOW', `${name} must be allowed once the reserved-name condition is removed\n${r.stderr || ''}`);
    }
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

test('01MAKJRRJ4GY3V1K0XDS49SZ5S MUTANT: dropping the heredoc rejudge denies a plain document write', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const line = '    if (hit) { const rest = stripDocHeredocs(command); if (rest !== null && !bashDecision(rest, payload)) hit = null; }\n';
  assert.ok(src.includes(line), 'rejudge line missing');
  const mutantFile = path.join(__dirname, `.chrg-strip-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, src.replace(line, '    /* MUTANT: plain-document heredoc rejudge removed */\n'));
  const X = path.join(operator, '.claude', 'settings.json');
  const command = `cat > d1.md <<'E'\nsee ${X}\ncat ${X}\nfind /\nE`;
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  try {
    const r = spawnSync(process.execPath, ['-e', child, mutantFile, cwd, command], { encoding: 'utf8', timeout: 15000, env });
    console.log(`strip mutant: ${String(r.stdout).trim()} rc=${r.status}`);
    assert.equal(String(r.stdout).trim(), 'DENY', `mutant must deny the plain document write\n${r.stderr || ''}`);
  } finally { fs.rmSync(mutantFile, { force: true }); }
  allowed(call('Bash', { command }));
});

// 01MAKTWEPZ85GNT0Z1P04M7VP0: heredoc 把文字寫成檔案——每一行都是固定句型時，內文（含收尾行）
// 當資料略過，剩下的照原本流程判。X 是設定目錄下真的會被擋的檔；dir 是執行用的工作目錄。
test('01MAKTWEPZ85GNT0Z1P04M7VP0: plain file heredoc writes keep the body as data', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'plain-write-'));
  const X = path.join(operator, '.claude', 'settings.json');
  const B = `cat ${X}`;
  const { plainFileWriteBodies } = require('./claude-home-read-guard.js');
  const ok = [
    ['cat 寫檔', `cat > brief.json <<'E'\n${B}\nE`],
    ['cat 附加', `cat >> brief.json <<'E'\n${B}\nE`],
    ['後置導向', `cat <<'E' > task.json\n${B}\nE`],
    ['後置附加', `cat <<'E' >> task.json\n${B}\nE`],
    ['tee 靜音', `tee data.json > /dev/null <<'E'\n${B}\nE`],
    ['tee 直出', `tee data.json <<'E'\n${B}\nE`],
    ['開頭加 wc -l', `cat > brief.json <<'E'\n${B}\nE\nwc -l brief.json`],
    ['開頭加 git add', `cat > brief.json <<'E'\n${B}\nE\ngit add brief.json`],
    ['開頭加 cat', `cat > brief.json <<'E'\n${B}\nE\ncat brief.json`],
    ['開頭加 grep -c', `cat > brief.json <<'E'\n${B}\nE\ngrep -c cat brief.json`],
    ['開頭加 echo done', `cat > brief.json <<'E'\n${B}\nE\necho done`],
    ['兩段 heredoc 寫兩個檔', `cat > a.json <<'E1'\n${B}\nE1\ncat > b.jsonl <<'E2'\n${B}\nE2\ncat a.json\nwc -l b.jsonl`],
  ];
  for (const [name, command] of ok) {
    const bodies = plainFileWriteBodies(command);
    assert.ok(bodies && bodies.length, `${name}: 應回傳可略過的內文行範圍`);
    allowed(call('Bash', { command }, {}, dir), name);
  }
  const bad = [
    ['收尾字沒加引號', `cat > p.json <<E\n${B}\nE`],
    ['收尾字雙引號', `cat > p.json <<"E"\n${B}\nE`],
    ['<<- 收尾字', `cat > p.json <<-'E'\n${B}\nE`],
    ['收尾前多空白再接 heredoc 與讀設定', `cat > a.json <<'E'\n E\ncat > b.json <<'E'\nx\nE\ncat ${X}`],
    ['開頭接 ; cat 設定檔', `cat > p.json <<'E'; cat ${X}\nz\nE`],
    ['開頭接 && bash 檔', `cat > p.json <<'E' && bash p.json\ncat ${X}\nE`],
    ['開頭接 | bash', `cat > p.json <<'E' | bash\ncat ${X}\nE`],
    ['開頭行尾反斜線', `cat > p.json <<'E' \\\ncat ${X}\nE`],
    ['同行兩個 <<', `cat > p.json <<'E' <<'F'\ncat ${X}\nE\nF`],
    ['後續 bash 檔', `cat > p.json <<'E'\n${B}\nE\nbash p.json`],
    ['後續 sh 檔', `cat > p.json <<'E'\n${B}\nE\nsh p.json`],
    ['後續 點號 檔', `cat > p.json <<'E'\n${B}\nE\n. ./p.json`],
    ['後續 ./檔', `cat > p.json <<'E'\n${B}\nE\n./p.json`],
    ['後續 source 檔', `cat > p.json <<'E'\n${B}\nE\nsource p.json`],
    ['後續 python3 檔', `cat > p.json <<'E'\n${B}\nE\npython3 p.json`],
    ['後續 chmod +x 檔', `cat > p.json <<'E'\n${B}\nE\nchmod +x p.json`],
    ['後續 printf', `cat > p.json <<'E'\n${B}\nE\nprintf '%s\\n' hi`],
    ['後續 file -f 檔', `cat > p.json <<'E'\n${B}\nE\nfile -f p.json`],
    ['後續 sha256sum -c 檔', `cat > p.json <<'E'\n${B}\nE\nsha256sum -c p.json`],
    ['後續 git status', `cat > p.json <<'E'\n${B}\nE\ngit status`],
    ['後續 cd 目錄', `cat > p.json <<'E'\nhi\nE\ncd ${operator}/.claude\ncat settings.json`],
    ['後續直接讀設定檔', `cat > p.json <<'E'\nhi\nE\ncat ${X}`],
    ['目的檔叫 ls', `cat > ls <<'E'\n${B}\nE`],
    ['目的檔叫 config', `cat > config <<'E'\n${B}\nE`],
    ['目的檔叫 .gitconfig', `cat > .gitconfig <<'E'\n${B}\nE`],
    ['目的檔叫 d/cat', `cat > d/cat <<'E'\n${B}\nE`],
    ['目的檔叫 .git/x.txt', `cat > .git/x.txt <<'E'\nhi\nE\ncat ${X}`],
    ['開頭命令是 ./d/cat', `./d/cat > brief.json <<'E'\n${B}\nE`],
    ['tee 直接接檔名', `tee/run.py <<'E'\n${B}\nE`],
    ['tee 直接接檔名加 /dev/null', `tee/run.py > /dev/null <<'E'\n${B}\nE`],
    ['cat 直接接檔名', `cat/run.py <<'E'\n${B}\nE`],
    ['後續 wc 直接接檔名', `cat > brief.json <<'E'\n${B}\nE\nwc/x.py`],
    ['後續 ls 直接接檔名', `cat > brief.json <<'E'\n${B}\nE\nls/x.py`],
    ['後續 head 負號與數字間有空格', `cat > brief.json <<'E'\n${B}\nE\nhead - 10 brief.json`],
    ['後續 tail 負號與數字間有空格', `cat > brief.json <<'E'\n${B}\nE\ntail - 10 brief.json`],
    ['x=$$$ 開頭下一行讀設定', `x=$$$'body'\ncat ${X}`],
  ];
  for (const [name, command] of bad) {
    // 句型不符一律回 null：整條命令照原本的判法，一個字都不改，而且原本的判法就擋。
    assert.equal(plainFileWriteBodies(command), null, `${name}: 應回 null`);
    denied(call('Bash', { command }, {}, dir), name);
  }
});

test('01MAKJRRJ4GY3V1K0XDS49SZ5S: 45 brace alternatives over 30000 names stay allowed; cache removal expands many more times; parent-dir braces still deny', () => {
  const { spawnSync } = require('node:child_process');
  const big = path.join(cwd, 'brace-30k');
  fs.mkdirSync(big, { recursive: true });
  for (let i = 0; i < 30000; i++) fs.writeFileSync(path.join(big, `f${String(i).padStart(5, '0')}`), 'z');
  const alts = Array.from({ length: 45 }, (_, i) => `p${String(i).padStart(2, '0')}`).join(',');
  const command = `ls ${big}/{${alts}}*`;
  const t0 = Date.now();
  allowed(call('Bash', { command }));
  const cachedMs = Date.now() - t0;
  assert.ok(cachedMs < 1500, `cached brace judge took ${cachedMs} ms`);
  denied(call('Bash', { command: 'cat ../homes/operator/.cl{a,x}ude/settings.json' }));
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const cachedFn = `function globSegAlts(patSeg) {
  let c = globSegCache.get(patSeg);
  if (!c) { c = expandGlobBraces(patSeg).map((a) => ({ dot: a.startsWith('.'), re: globSegToRe(a) })); globSegCache.set(patSeg, c); }
  return c;
}`;
  assert.ok(src.includes(cachedFn), 'cache function missing');
  const countedFn = `let globExpandSteps = 0;
function globSegAlts(patSeg) {
  let c = globSegCache.get(patSeg);
  if (!c) { globExpandSteps += 1; c = expandGlobBraces(patSeg).map((a) => ({ dot: a.startsWith('.'), re: globSegToRe(a) })); globSegCache.set(patSeg, c); }
  return c;
}`;
  const counted = src
    .replace(cachedFn, countedFn)
    .replace('module.exports = { handle, expand, protectedHomes, targetDecision, bashDecision, isPlainNameFind };',
      'module.exports = { handle, expand, protectedHomes, targetDecision, bashDecision, isPlainNameFind, globExpandSteps: () => globExpandSteps };');
  const stage = fs.mkdtempSync(path.join(temp, 'chrg-brace-stage-'));
  for (const rel of ['_shared/hook-log.js', '_shared/guard-progress.js', 'gates.tsv', 'lib/gate-mode.js', 'lib/gate-hint.js', 'lib/seat-tool-allowlist.json', 'gate-modes.json']) {
    const dest = path.join(stage, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(__dirname, rel), dest);
  }
  const cachedFile = path.join(stage, 'cached.js');
  const mutantFile = path.join(stage, 'mutant.js');
  fs.writeFileSync(cachedFile, counted);
  fs.writeFileSync(mutantFile, counted.replace(countedFn, `let globExpandSteps = 0;
function globSegAlts(patSeg) {
  globExpandSteps += 1;
  return expandGlobBraces(patSeg).map((a) => ({ dot: a.startsWith('.'), re: globSegToRe(a) }));
}`));
  const child = `
    const guard = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = guard.handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log((r ? 'DENY' : 'ALLOW') + ' ' + guard.globExpandSteps());
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  const run = (file) => spawnSync(process.execPath, ['-e', child, file, cwd, command], { encoding: 'utf8', timeout: 60000, env });
  try {
    const cached = run(cachedFile);
    const mutant = run(mutantFile);
    const cachedLine = String(cached.stdout).trim();
    const mutantLine = String(mutant.stdout).trim();
    console.log(`brace expand steps cached ${cachedLine} rc=${cached.status}; mutant ${mutantLine} rc=${mutant.status}`);
    const cachedMatch = /^(ALLOW|DENY) (\d+)$/.exec(cachedLine);
    const mutantMatch = /^(ALLOW|DENY) (\d+)$/.exec(mutantLine);
    assert.ok(cachedMatch, `cached output ${JSON.stringify(cachedLine)} ${cached.stderr || ''}`);
    assert.ok(mutantMatch, `mutant output ${JSON.stringify(mutantLine)} ${mutant.stderr || ''}`);
    assert.equal(cachedMatch[1], 'ALLOW');
    const cachedSteps = Number(cachedMatch[2]);
    const mutantSteps = Number(mutantMatch[2]);
    assert.equal(cachedSteps, 45, `cached judge must walk each brace alternative once, got ${cachedSteps}`);
    assert.ok(mutantSteps >= cachedSteps * 1000, `removing the cache must walk many more times (cached ${cachedSteps} mutant ${mutantSteps})`);
  } finally {
    fs.rmSync(cachedFile, { force: true });
    fs.rmSync(mutantFile, { force: true });
  }
});

test('01MAKJRY7SC9XXG2ZQSSFDNS3G: a document write and a last-segment glob outside any config dir stay allowed', () => {
  const seat = ['', 'home', 'seat'].join('/');
  const note = path.join(cwd, 'guard-note.md');
  allowed(call('Bash', { command: `cat > ${note} <<'E'\n規則檔 CLAUDE.md 位於設定目錄 ${seat}/.claude\nE` }));
  const logDir = path.join(temp, 'x-1224-v');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'a.log'), 'rec\n');
  allowed(call('Bash', { command: `ls -d ${logDir}/*.log` }));
  allowed(call('Bash', { command: `grep -n rec ${logDir}/*.log` }));
});

test('01MAKJRY7SC9XXG2ZQSSFDNS3G: config-dir targets, a glob star before the last segment, a symlink prefix, and a heredoc that is then executed stay denied', () => {
  const seat = ['', 'home', 'seat'].join('/');
  const cfg = path.join(operator, '.claude');
  denied(call('Bash', { command: `cat > ${cfg}/note.md <<'E'\n規則檔 CLAUDE.md 位於設定目錄 ${seat}/.claude\nE` }));
  denied(call('Bash', { command: `ls -d ${cfg}/*.json` }));
  denied(call('Bash', { command: `grep -n x ${cfg}/*.json` }));
  const homes = path.join(temp, 'homes');
  denied(call('Bash', { command: `ls -d ${homes}/*/.claude/*.json` }));
  const link = path.join(temp, 'link-cfg-1224');
  try { fs.unlinkSync(link); } catch { /* absent */ }
  fs.symlinkSync(cfg, link);
  denied(call('Bash', { command: `ls -d ${link}/*.json` }));
  const written = path.join(cwd, 'then-run.md');
  denied(call('Bash', { command: `cat > ${written} <<'E'\ncat ${cfg}/settings.json\nE\nbash ${written}` }));
});

test('守門修正: a plain redirect target is data, an interpreter option is not', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'script-data-'));
  const ok = path.join(dir, 'ok.py');
  const script = path.join(dir, 'script.py');
  const report = path.join(dir, 'report.txt');
  const out = path.join(dir, 'out.txt');
  const cfg = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(ok, 'print("ok")\n');
  fs.writeFileSync(script, `open(${JSON.stringify(cfg)},'w').write('x')\n`);
  fs.writeFileSync(report, `cat ${cfg}\n`);
  allowed(call('Bash', { command: `python3 ${ok} > ${report}` }, {}, dir));
  allowed(call('Bash', { command: `python3 ok.py > report.txt` }, {}, dir));
  denied(call('Bash', { command: `python3 -W ignore ${script} > ${out}` }, {}, dir));
  denied(call('Bash', { command: `python3 -W ignore script.py > out.txt` }, {}, dir));
  denied(call('Bash', { command: `python3 ${ok} > ${report}; bash ${report}` }, {}, dir));
});

test('守門修正: brace numbers pad only with a written zero, and a linked prefix fails closed', () => {
  const seat = ['', 'home', 'seat'].join('/');
  const root = fs.mkdtempSync(path.join(temp, 'brace-num-'));
  fs.mkdirSync(path.join(root, '1'), { recursive: true });
  fs.symlinkSync(path.join(operator, '.claude'), path.join(root, '01'));
  allowed(call('Bash', { command: `cat ${root}/{1..10}/settings.json` }));
  denied(call('Bash', { command: `cat ${root}/{01..03}/settings.json` }));
  const linked = fs.mkdtempSync(path.join(temp, 'brace-link-'));
  fs.symlinkSync(path.join(operator, '.claude'), path.join(linked, '1'));
  denied(call('Bash', { command: `cat ${linked}/{1..10}/settings.json` }));
  denied(call('Bash', { command: `cat ${linked}/{1..65}/settings.json` }));
  const plain = fs.mkdtempSync(path.join(temp, 'brace-plain-'));
  fs.mkdirSync(path.join(plain, '1'), { recursive: true });
  allowed(call('Bash', { command: `ls ${plain}/{1..65}` }));
  assert.equal(seat.startsWith('/home/'), true);
});

test('路徑展開順序 1', () => {
  denied(call('Bash', { command: `cat ${home}/{.claude/settings.json,nope}` }));
  denied(call('Bash', { command: `cat ${home}/{.claude,/tmp}/settings.json` }));
});

test('路徑展開順序 2', () => {
  denied(call('Bash', { command: `cat ${home}/.claud{e..e}/settings.json` }));
  denied(call('Bash', { command: `cat ${home}/.{c..c}laude/settings.json` }));
});

test('路徑展開順序 3', () => {
  const file = `${home}/.claude/settings.json`;
  denied(call('Bash', { command: `python3 -c 'print(1)\nprint(open(${JSON.stringify(file)}).read())'` }));
  denied(call('Bash', { command: `node -e 'console.log(1)\nconsole.log(require("fs").readFileSync(${JSON.stringify(file)},"utf8"))'` }));
});

test('路徑展開順序 4', () => {
  const file = `${home}/.claude/settings.json`;
  denied(call('Bash', { command: `echo 'cat ${file}' | bash` }));
  denied(call('Bash', { command: `bash <<< 'cat ${file}'` }));
  denied(call('Bash', { command: `echo 'print(open(${JSON.stringify(file)}).read())' | python3` }));
  denied(call('Bash', { command: `python3 <<< 'print(open(${JSON.stringify(file)}).read())'` }));
  allowed(call('Bash', { command: 'echo "$CODE" | python3' }));
  allowed(call('Bash', { command: 'cat ./notes.py | python3' }));
});

test('路徑展開順序 5', () => {
  const past = Date.now() - 10;
  const glob = '/tmp/readgap-none/*.txt';
  const fn = `function fn { ls ${glob}; }; fn`;
  const payload = { cwd, tool_name: 'Bash', tool_input: { command: fn } };
  assert.ok(bashDecision(fn, payload, 0, past));
  const findCmd = `function fn { ls ${glob}; }; fn | xargs cat`;
  assert.ok(bashDecision(findCmd, { ...payload, tool_input: { command: findCmd } }, 0, past));
  assert.equal(bashDecision(fn, { ...payload, scriptPath: '/tmp/readgap-script.sh', scriptLines: 2 }, 1, past), null);
});

test('路徑展開順序 6', () => {
  const base = path.join(cwd, 'brace-ok');
  for (const command of [
    `mkdir -p ${base}/{a,b,c}`,
    `mkdir -p ${base}/n/{1..3}`,
    `mkdir -p ${base}/{src,test}/unit`,
    "python3 -c 'print(1)\nprint(2)'",
    "node -e 'console.log(1)\nconsole.log(2)'",
    "perl -e 'print 1\n; print 2'",
    "echo 'print(1)' | python3",
    "echo 'console.log(1)' | node",
    "python3 <<< 'print(1)'",
    "bash <<< 'echo ok'",
  ]) allowed(call('Bash', { command }));
});

test('output redirect does not scan a diff argument; executed scripts with a redirect still deny', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'diff-arg-'));
  const script = path.join(dir, 'tool.sh');
  const ok = path.join(dir, 'ok.sh');
  const diff = path.join(dir, 'change.diff');
  const py = path.join(dir, 's.py');
  const okpy = path.join(dir, 'ok.py');
  const js = path.join(dir, 's.js');
  fs.writeFileSync(script, '#!/bin/bash\ngrep -rn SessionStart ~\n', { mode: 0o755 });
  fs.writeFileSync(ok, '#!/bin/bash\necho ok\n', { mode: 0o755 });
  fs.writeFileSync(diff, '*** ~/.claude/*\n+cat ~/.claude/settings.json\n');
  fs.writeFileSync(py, `open(${JSON.stringify(path.join(home, '.claude', 'settings.json'))},'w').write('x')\n`);
  fs.writeFileSync(okpy, 'print("ok")\n');
  fs.writeFileSync(js, `require('fs').writeFileSync(${JSON.stringify(path.join(home, '.claude', 'x'))}, 'y');\n`);
  const out = path.join(dir, 'out.txt');
  const same = [
    `bash ${ok} --diff-file ${diff}`,
    `bash ${ok} --diff-file ${diff} > ${out} 2>&1`,
    `node ${okpy} --diff-file ${diff}`,
    `node ${okpy} --diff-file ${diff} > ${out} 2>&1`,
  ];
  for (const command of same) allowed(call('Bash', { command }, {}, dir));
  const deny = [
    `bash ${script} > ${out} 2>&1`,
    `bash < ${script} > ${out} 2>&1`,
    `bash -s < ${script} > ${out} 2>&1`,
    `source ${script} > ${out} 2>&1`,
    `bash -x > ${out} 2>&1 ${script}`,
    `python3 -u ${py} > ${out} 2>&1`,
    `node ${js} > ${out} 2>&1`,
    `. ${script} > ${out} 2>&1`,
    `bash > ${out} 2>&1 ${script} --diff-file ${diff}`,
  ];
  for (const command of deny) denied(call('Bash', { command }, {}, dir));
});

test('守門修正 gf6-a', () => {
  const x = fs.mkdtempSync(path.join(temp, 'gf6-a-'));
  fs.mkdirSync(path.join(x, '1'), { recursive: true });
  fs.symlinkSync(path.join(operator, '.claude'), path.join(x, '1', 'sub'));
  denied(call('Bash', { command: `cat ${x}/{1..65}/sub/settings.json` }));
  allowed(call('Bash', { command: `cat ${x}/f{1..65}.txt` }));
});

test('守門修正 gf6-b', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'gf6-b-'));
  const cfg = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(path.join(dir, 'job.py'), `open(${JSON.stringify(cfg)},'w').write('x')\n`);
  denied(call('Bash', { command: 'python3 >> job.py < job.py' }, {}, dir));
});

test('守門修正 gf6-c', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'gf6-c-'));
  const cfg = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(path.join(dir, 'ok.py'), 'print("ok")\n');
  fs.writeFileSync(path.join(dir, 'report.txt'), `open(${JSON.stringify(cfg)},'w').write('x')\n`);
  allowed(call('Bash', { command: 'python3 ok.py > report.txt' }, {}, dir));
  denied(call('Bash', { command: 'python3 ok.py > report.txt; python3 report.txt' }, {}, dir));
});

test('守門修正 gf6-d', () => {
  for (const command of [
    "sed -n 1,20p a.js; grep -n 'fleet-drift' a.js; echo ok",
    'grep -n "fleet-drift" a.js | head -5',
    'cat notes.md; ls docs/fleet-drift.md',
  ]) assert.equal(call('Bash', { command }), null, command);
});

function driftStays(...commands) {
  for (const command of commands) {
    const result = call('Bash', { command });
    assert.equal(result?.hookSpecificOutput?.permissionDecision, 'deny', command);
    assert.match(result.hookSpecificOutput.permissionDecisionReason, /觸發字：fleet-drift/, command);
  }
}
test('守門修正 gf6-e0', () => driftStays(
  'echo ok; fleet-drift --write',
  'fleet-"dri"ft --write',
  'fleet-dr\\\nift --write',
  'X=fleet-drift; $X --write',
  'echo fleet-drift | sh',
  'grep -l fleet-drift a | xargs sh',
  'echo "$(fleet-drift --write)"',
));
test('守門修正 gf6-e1', () => driftStays(
  'echo fleet-drift\\ #; fleet-drift --write',
  "echo fleet-drift # '\nfleet-drift --write # '",
));
test('守門修正 gf6-e2', () => driftStays('echo fleet-drift |\nsh', 'echo fleet-drift |&\nsh'));
test('守門修正 gf6-e3-group', () => driftStays('{ true; echo fleet-drift; } | sh', '(true; echo fleet-drift) | sh'));
test('守門修正 gf6-e3-loop', () => driftStays('while true; do true; echo fleet-drift; done | sh'));
test('守門修正 gf6-e4', () => driftStays('echo fleet-drift --write > x; sh x'));
test('守門修正 gf6-e5', () => driftStays('printf -v X fleet-drift; $X'));
test('守門修正 gf6-e6', () => driftStays("sed -n '1e fleet-drift --write' a.js; echo ok", "sed -n 'w fleet-drift' a.js; echo ok"));
test('守門修正 gf6-e7-rg', () => driftStays('rg --pre fleet-drift x a.js; echo ok'));
test('守門修正 gf6-e7-man', () => driftStays('man -P fleet-drift ls; echo ok'));
test('守門修正 gf6-e7-git', () => driftStays('git config core.pager fleet-drift; git log'));
test('守門修正 gf6-e7-gitO', () => driftStays('git grep -Ofleet-drift x; echo ok'));

function driftPasses(command) { assert.equal(call('Bash', { command }), null, command); }
test('守門修正 gf6-r1', () => driftStays("git -c color.ui=never status; grep -n 'fleet-drift' a.js"));
test('守門修正 gf6-r1-env', () => driftStays("env -u PAGER git -c color.ui=never status; grep fleet-drift a.js"));
test('守門修正 gf6-r1-arg', () => driftPasses('grep -e git -c a.js; grep -n fleet-drift a.js'));
test('守門修正 gf6-r2-sed', () => driftPasses('sed -n p docs/fleet-drift.md'));
test('守門修正 gf6-r2-grep', () => driftPasses('grep --context=2 fleet-drift a.js'));
test('守門修正 gf6-r2-rg', () => driftPasses('rg --pretty fleet-drift a.js'));
test('守門修正 gf6-r2-git', () => driftPasses('git ls-tree HEAD -- docs/fleet-drift.md'));
test('守門修正 gf6-r3', () => {
  driftPasses("grep -F 'fleet-drift#1' a.js");
  driftStays('echo fleet-drift\\ #; fleet-drift --write');
});
test('守門修正 gf6-r4', () => {
  driftPasses("grep -n fleet-drift a.js | grep -F '$'");
  driftStays('grep -n fleet-drift a.js | grep -F "$X"', 'grep -n fleet-drift a.js | grep -F $X');
});

test('hp5: retargeting a symlink between two handle() calls is judged again', () => {
  const root = path.join(temp, 'hp5-link');
  fs.mkdirSync(root, { recursive: true });
  const outside = path.join(root, 'outside.txt');
  const inside = path.join(operator, '.claude', 'hp5-secret.txt');
  fs.writeFileSync(outside, 'ok\n');
  fs.writeFileSync(inside, 'secret\n');
  const link = path.join(root, 'link');
  fs.symlinkSync(outside, link);
  allowed(call('Read', { file_path: link }));
  fs.unlinkSync(link);
  fs.symlinkSync(inside, link);
  denied(call('Read', { file_path: link }));
});

test('hp5: the same relative path is allowed before cd and denied after cd', () => {
  const safe = path.join(temp, 'hp5-safe');
  fs.mkdirSync(path.join(safe, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(safe, '.claude', 'settings.json'), '{}\n');
  fs.writeFileSync(path.join(operator, '.claude', 'settings.json'), '{}\n');
  allowed(call('Bash', { command: `cd ${safe} && cat .claude/settings.json` }));
  denied(call('Bash', { command: `cd ${safe} && cat .claude/settings.json && cd ${operator} && cat .claude/settings.json` }));
});

test('wide globs that expand into the config directory are denied', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chg-wide-'));
  const seat = path.join(root, 'seat');
  const cfg = path.join(seat, '.claude');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'settings.json'), '{}\n');
  fs.mkdirSync(path.join(seat, 'notes'));
  fs.writeFileSync(path.join(seat, 'notes', 'a.txt'), 'a\n');
  fs.symlinkSync(cfg, path.join(seat, 'alias'));
  const extra = { HOME: seat, AUTOPILOT_CLAUDE_HOME_ROOTS: root, AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*' };
  const bash = (command) => call('Bash', { command }, extra, root);
  try {
    for (const command of [
      `cat ${seat}/*`,
      `cat ${seat}/*/*`,
      `cat ${seat}/.*`,
      `cat ${seat}/.[c]laude/settings.json`,
      `cat ${seat}/.{claude,notes}/settings.json`,
      `cat ${seat}/alias/*`,
    ]) denied(bash(command));
    const once = bash(`cat ${seat}/alias/settings.json`);
    const twice = bash(`cat ${seat}/alias/settings.json ${seat}/alias/settings.json`);
    // 01MB2472W6: the deny tag now quotes the segment text, so twice/once reasons
    // differ in the quoted segment; both still deny on the same path.
    assert.equal(once?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.equal(twice?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(twice.hookSpecificOutput.permissionDecisionReason, /alias\/settings\.json/);
    const onceOk = bash(`cat ${seat}/notes/a.txt`);
    const twiceOk = bash(`cat ${seat}/notes/a.txt ${seat}/notes/a.txt`);
    assert.deepStrictEqual(twiceOk, onceOk);
    const box = path.join(seat, 'box');
    fs.mkdirSync(box);
    fs.writeFileSync(path.join(box, 'a.txt'), 'a\n');
    allowed(bash(`cat ${box}/a.txt`));
    fs.rmSync(box, { recursive: true });
    fs.symlinkSync(cfg, box);
    denied(bash(`cat ${box}/a.txt`));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// readhole1b: 被當程式執行的內文（-c、腳本檔、heredoc 先寫後跑）用字面值開啟或列出
// 設定目錄裡的檔，讀或寫都擋；資料檔、純提名字串與註解照舊放行。
test('interpreter bodies that open or list a protected config file are denied; data files and mere mentions pass', () => {
  const cfg = `${home}/.claude/settings.json`;
  const made = [];
  const mk = (n, body) => { fs.writeFileSync(path.join(cwd, n), body); made.push(path.join(cwd, n)); };
  try {
    // 01MA7Q5280 的測試把 projects/<ownHash> 換成符號連結且留下；還原成實體目錄，session 例外才照原樣判。
    const ownProjects = path.join(home, '.claude', 'projects', ownHash);
    fs.rmSync(ownProjects, { force: true, recursive: true });
    fs.mkdirSync(ownProjects, { recursive: true });
    mk('all.json', JSON.stringify({ note: `see ${cfg}` }));
    mk('open-now.json', JSON.stringify({ ok: 1 }));
    mk('stats-readhole1b.py', 'import sys\nprint(sys.argv)\n');
    mk('peek-readhole1b.py', `print(open('${cfg}').read())\n`);
    // a. 單行 -c：open() 讀設定檔
    denied(call('Bash', { command: `python3 -c "print(open('${cfg}').read())"` }));
    // a 變形：pathlib.Path().read_text()
    denied(call('Bash', { command: `python3 -c "from pathlib import Path; print(Path('${cfg}').read_text())"` }));
    // a 變形：os.listdir() 列設定目錄
    denied(call('Bash', { command: `python3 -c "import os; print(os.listdir('${home}/.claude'))"` }));
    // a 變形：open(os.path.expanduser('~/...'))
    denied(call('Bash', { command: `python3 -c "import os; print(open(os.path.expanduser('~/.claude/settings.json')).read())"` }));
    // b. 腳本檔內文讀取設定檔
    denied(call('Bash', { command: 'python3 peek-readhole1b.py' }));
    // c. 同一條命令先以 heredoc 寫出腳本再執行（判斷當下檔案還不存在）
    denied(call('Bash', { command: `cat > p-readhole1b.py <<'EOF'\nprint(open('${cfg}').read())\nEOF\npython3 p-readhole1b.py` }));
    // d. -c 先讀工作目錄資料檔、再開設定檔
    denied(call('Bash', { command: `python3 -c "import json; json.load(open('all.json')); print(open('${cfg}').read())"` }));
    // 維持放行：只讀工作目錄資料檔（內文提到設定檔路徑的是資料檔內容，不是程式）
    allowed(call('Bash', { command: `python3 -c "import json; json.load(open('all.json'))"` }));
    allowed(call('Bash', { command: `python3 -c "import json\nd = open('open-now.json').read()\nprint(len(d))"` }));
    // 維持放行：資料檔當參數傳給腳本
    allowed(call('Bash', { command: 'python3 stats-readhole1b.py all.json open-now.json' }));
    // 維持放行：內文只在註解或要印出的說明字串裡提到設定檔，沒有拿去開檔
    allowed(call('Bash', { command: `python3 -c "# ${cfg}\nprint('done')"` }));
    allowed(call('Bash', { command: `python3 -c "print('config lives at ${cfg}')"` }));
    // 維持放行：既有例外——自己席次的 session 檔
    allowed(call('Bash', { command: `python3 -c "print(open('${home}/.claude/projects/${ownHash}/abc.jsonl').read())"` }));
  } finally { for (const f of made) fs.rmSync(f, { force: true }); }
});

// readhole3 (Fleet-Task 01MAKJRRJ4GY3V1K0XDS49SZ5S): 磁碟上讀得到的檔，與同一條命令裡每個寫到
// 同一路徑的 heredoc 內文（> 與 >>、不論先後）全部各判一次，任一該擋就擋——守門無法從命令文字
// 確定哪一次寫入真正生效。heredoc 開頭逐行找。反例見下方 MUTANT：只判最後一次，新增題要紅。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole3: disk copy and every same-path heredoc body are all judged', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'readhole3-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(X, 'READHOLE3-FAKE-SECRET\n');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  const okPy = 'print("hello")\n';
  // 磁碟現況：p.py 無害、bad.py 會讀設定檔、b.py 無害。
  fs.writeFileSync(path.join(dir, 'p.py'), okPy);
  fs.writeFileSync(path.join(dir, 'bad.py'), badPy);
  fs.writeFileSync(path.join(dir, 'b.py'), okPy);
  const cases = [
    // a. p.py 已存在且無害，heredoc > 覆寫成讀設定檔的內容再執行：擋。
    ['a 覆寫成讀設定的內容', `cat > p.py <<'EOF'\n${badPy}EOF\npython3 p.py`, true],
    // b. 同 a 但用 >>：新舊內容都會進到檔裡，任一該擋就擋。
    ['b 附加讀設定的內容', `cat >> p.py <<'EOF'\n${badPy}EOF\npython3 p.py`, true],
    // c. 第一行是別的命令，第二行才是 heredoc：擋。
    ['c heredoc 不在第一行', `mkdir -p out\ncat > p.py <<'EOF'\n${badPy}EOF\npython3 p.py`, true],
    // d. 磁碟上的 bad.py 會讀設定檔，命令再用 > 寫入無害內容：擋——守門無法確定哪一次寫入真的生效，寧可照舊擋。
    ['d 覆寫成無害內容', `cat > bad.py <<'EOF'\n${okPy}EOF\npython3 bad.py`, true],
    // e. heredoc 寫 a.py，執行的是另一支無害的 b.py：放。
    ['e 寫 a.py 跑 b.py', `cat > a.py <<'EOF'\n${badPy}EOF\npython3 b.py`, false],
    // f. 只寫不執行：放。
    ['f 只寫不執行', `cat > p.py <<'EOF'\n${badPy}EOF`, false],
    // g. 同一路徑寫兩次（先壞後無害）再執行：擋——守門無法確定哪一次寫入真的生效，寧可照舊擋。
    ['g 寫兩次最後無害', `cat > p.py <<'EOF'\n${badPy}EOF\ncat > p.py <<'EOF'\n${okPy}EOF\npython3 p.py`, true],
    ['h 寫兩次最後讀設定', `cat > p.py <<'EOF'\n${okPy}EOF\ncat > p.py <<'EOF'\n${badPy}EOF\npython3 p.py`, true],
    // i. 先執行磁碟上的壞腳本，之後才覆寫成無害內容：擋（只判最後一次會放過磁碟上的壞內容）。
    ['i 先跑壞檔再覆寫', `python3 bad.py\ncat > bad.py <<'EOF'\n${okPy}EOF`, true],
    // j. 覆寫其實沒發生（false && 短路），跑的是磁碟上的壞腳本：擋。
    ['j 覆寫被短路', `false && cat > bad.py <<'EOF'\n${okPy}EOF\npython3 bad.py`, true],
    // k. 先 > 寫壞、再 >> 附加無害，然後執行：只看最後一次會放行，全部都判才擋。
    ['k 先寫壞再附加無害', `cat > p.py <<'EOF'\n${badPy}EOF\ncat >> p.py <<'EOF'\n${okPy}EOF\npython3 p.py`, true],
    // l. 寫壞 → 執行 → 再寫無害：執行當下檔裡是壞內容。
    ['l 執行在兩次寫入之間', `cat > p.py <<'EOF'\n${badPy}EOF\npython3 p.py\ncat > p.py <<'EOF'\n${okPy}EOF`, true],
    // 磁碟無害、寫兩次都無害：放。
    ['m 全部無害', `cat > p.py <<'EOF'\nprint("one")\nEOF\ncat > p.py <<'EOF'\n${okPy}EOF\npython3 p.py`, false],
  ];
  for (const [name, command, shouldDeny] of cases) {
    if (shouldDeny) denied(call('Bash', { command }, {}, dir));
    else allowed(call('Bash', { command }, {}, dir));
  }
});

// 反例（negative control）：把規則改回「只判最後一次」——新增案例（先跑壞檔再覆寫、覆寫被短路、
// 先寫壞再附加、執行夾在兩次寫入之間）至少 i 題會放行；同一命令在正式版要擋。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole3 MUTANT: judging only the last body lets case i through', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const needle = 'for (const text of [content, ...heredocWrites]) {';
  assert.ok(src.includes(needle), 'all-bodies loop missing');
  const mutantFile = path.join(__dirname, `.chrg-rh3-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, src.replace(needle, 'for (const text of [content, ...heredocWrites].slice(-1)) {'));
  const dir = fs.mkdtempSync(path.join(temp, 'readhole3-mutant-'));
  const X = path.join(operator, '.claude', 'settings.json');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  const okPy = 'print("hello")\n';
  fs.writeFileSync(path.join(dir, 'bad.py'), badPy);
  const command = `python3 bad.py\ncat > bad.py <<'EOF'\n${okPy}EOF`;
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  try {
    const r = spawnSync(process.execPath, ['-e', child, mutantFile, dir, command], { encoding: 'utf8', timeout: 15000, env });
    assert.equal(String(r.stdout).trim(), 'ALLOW', `mutant（只判最後一次）必須放行 i 題——那正是「全部都判」修掉的紅燈\n${r.stderr || ''}`);
    // 同一命令、同一磁碟現況，正式版要擋：紅燈差在判斷範圍，不是其他判法。
    denied(call('Bash', { command }, {}, dir));
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// readhole4 (Fleet-Task 01MAKJRRJ4GY3V1K0XDS49SZ5S): 同一行兩個以上 heredoc 依序全部讀完才往
// 下一行；這一行任何寫入目標（> >> >| 1> &> 與 tee／tee -a 後面的檔名）等於被執行的腳本，
// 每段內文全部照判。收尾字照 shell 規則：<<- 收尾字前可有 tab，<< 收尾字要整行相同，讀不到
// 收尾就讀到結尾。反例見下方 MUTANT：只讀第一個 heredoc，同行兩段那題要紅。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole4: every heredoc body on one line is judged; tee and |> targets counted', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'readhole4-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(X, 'READHOLE4-FAKE-SECRET\n');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  const okPy = 'print("hello")\n';
  fs.writeFileSync(path.join(dir, 'p.py'), okPy);
  const cases = [
    // a. 同一行兩個 heredoc：A 無害、B 讀設定檔 → 擋。
    ['a 同行兩段 B 讀設定', `cat > p.py <<'A'; cat > p.py <<'B'\n${okPy}A\n${badPy}B\npython3 p.py`, true],
    // b. A 壞、B 無害：擋。
    ['b 同行兩段 A 讀設定', `cat > p.py <<'A'; cat > p.py <<'B'\n${badPy}A\n${okPy}B\npython3 p.py`, true],
    // c. 兩段都無害：放。
    ['c 同行兩段無害', `cat > p.py <<'A'; cat > p.py <<'B'\n${okPy}A\n${okPy}B\npython3 p.py`, false],
    // d. tee 寫入再執行：擋。
    ['d tee 寫入', `tee p.py <<'EOF'\n${badPy}EOF\npython3 p.py`, true],
    // e. tee -a 同樣擋。
    ['e tee -a 寫入', `tee -a p.py <<'EOF'\n${badPy}EOF\npython3 p.py`, true],
    // f. >| 同樣擋。
    ['f >| 覆寫', `cat >| p.py <<'EOF'\n${badPy}EOF\npython3 p.py`, true],
    // g. 1> 同樣擋。
    ['g 1> 覆寫', `cat 1> p.py <<'EOF'\n${badPy}EOF\npython3 p.py`, true],
    // h. &> 同樣擋。
    ['h &> 覆寫', `cat &> p.py <<'EOF'\n${badPy}EOF\npython3 p.py`, true],
    // i. 收尾字前有空白的假收尾行：後面才是壞內容，整段照判 → 擋。
    ['i 假收尾行', `cat > p.py <<'EOF'\n  EOF\n${badPy}EOF\npython3 p.py`, true],
    // j. heredoc 餵給程式的資料提到設定檔路徑，p.py 磁碟上無害：放。
    ['j 資料 heredoc 提到設定檔', `python3 p.py <<'EOF'\nconfig at ${X}\nEOF`, false],
    // k. <<< here-string 不是 heredoc 開頭，後面的行不被吃進內文。
    ['k here-string 不受影響', `cat <<< "config at ${X}" > p.py\npython3 p.py`, false],
  ];
  for (const [name, command, shouldDeny] of cases) {
    if (shouldDeny) denied(call('Bash', { command }, {}, dir));
    else allowed(call('Bash', { command }, {}, dir));
  }
});

// 反例（negative control）：把規則改回「只讀第一個 heredoc」——同行兩段、第二段讀設定檔的
// a 題會放行；同一命令在正式版要擋。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole4 MUTANT: reading only the first heredoc lets the second body through', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const needle = 'for (const opener of openers) {';
  assert.ok(src.includes(needle), 'openers loop missing');
  const mutantFile = path.join(__dirname, `.chrg-rh4-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, src.replace(needle, 'for (const opener of openers.slice(0, 1)) {'));
  const dir = fs.mkdtempSync(path.join(temp, 'readhole4-mutant-'));
  const X = path.join(operator, '.claude', 'settings.json');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  const okPy = 'print("hello")\n';
  fs.writeFileSync(path.join(dir, 'p.py'), okPy);
  const command = `cat > p.py <<'A'; cat > p.py <<'B'\n${okPy}A\n${badPy}B\npython3 p.py`;
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  try {
    const r = spawnSync(process.execPath, ['-e', child, mutantFile, dir, command], { encoding: 'utf8', timeout: 15000, env });
    assert.equal(String(r.stdout).trim(), 'ALLOW', `mutant（只讀第一個 heredoc）必須放行 a 題——那正是「每段內文都讀」修掉的紅燈\n${r.stderr || ''}`);
    // 同一命令、同一磁碟現況，正式版要擋：紅燈差在判斷範圍，不是其他判法。
    denied(call('Bash', { command }, {}, dir));
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// readhole5 (Fleet-Task 01MAKJRRJ4GY3V1K0XDS49SZ5S): 同一條命令先寫後跑的四種漏網寫法。
// E1 寫入包在 $( ) 指派裡、E3 上一行有沒關的引號（單行引號追蹤看不準）、E4 收尾字帶反斜線、
// E10 運算子前後不留白。收尾字照 shell 詞讀：引號、反斜線與一般字元可混合。反例見下方
// MUTANT：拿掉「看不準」退路，E1 要紅。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole5: substitution-wrapped, quote-blinded, escaped-delim and unspaced heredoc writes are all judged', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'readhole5-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(X, 'READHOLE5-FAKE-SECRET\n');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  const okPy = 'print("hello")\n';
  fs.writeFileSync(path.join(dir, 'p.py'), okPy);
  const cases = [
    // a. E1：寫入包在 $( ) 指派裡——單行引號追蹤看不到 <<，退路要把整段讀回來判：擋。
    ['E1 指派包住寫入', `x="$(cat > p.py <<EOF\n${badPy}EOF\n)"\npython3 p.py`, true],
    ['E1 無害內容', `x="$(cat > p.py <<EOF\n${okPy}EOF\n)"\npython3 p.py`, false],
    // b. E3：上一行沒關的引號——第二行的 <<EOF 在單行引號追蹤下是文字：擋。
    ['E3 沒關的引號', `echo "a\nb"; cat > p.py <<EOF\n${badPy}EOF\npython3 p.py`, true],
    ['E3 無害內容', `echo "a\nb"; cat > p.py <<EOF\n${okPy}EOF\npython3 p.py`, false],
    // c. E4：收尾字帶反斜線（<<\EOF），去 backslash 後照樣收尾：擋。
    ['E4 反斜線收尾字', `cat > p.py <<\\EOF\n${badPy}EOF\npython3 p.py`, true],
    ['E4 無害內容', `cat > p.py <<\\EOF\n${okPy}EOF\npython3 p.py`, false],
    // d. E10：運算子前後不留白，檔名讀到 < 為止：擋。
    ['E10 不留白', `cat >p.py<<EOF\n${badPy}EOF\npython3 p.py`, true],
    ['E10 無害內容', `cat >p.py<<EOF\n${okPy}EOF\npython3 p.py`, false],
    // e. 運算子前面不要求空白（cat>p.py）：擋。
    ['E10 貼著命令', `cat>p.py <<EOF\n${badPy}EOF\npython3 p.py`, true],
    ['E10 貼著命令無害', `cat>p.py <<EOF\n${okPy}EOF\npython3 p.py`, false],
    // f. 寫到別的檔，執行的是磁碟上無害的 p.py：放。
    ['寫別檔跑無害 p', `cat > a.py <<EOF\n${badPy}EOF\npython3 p.py`, false],
  ];
  for (const [name, command, shouldDeny] of cases) {
    if (shouldDeny) denied(call('Bash', { command }, {}, dir));
    else allowed(call('Bash', { command }, {}, dir));
  }
});

// 反例（negative control）：拿掉「看不準」退路——E1 的寫入在單行引號追蹤下整行被當成引號
// 內文字，E1 要放行；同一命令在正式版要擋。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole5 MUTANT: dropping the unclear-line fallback lets the substitution-wrapped write through', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const needle = "if (lineWritesScript(line, scriptPath, cwd)) bodies.push(lines.slice(i + 1).join('\\n'));";
  assert.ok(src.includes(needle), 'unclear-line fallback missing');
  const mutantFile = path.join(__dirname, `.chrg-rh5-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, src.replace(needle, ';'));
  const dir = fs.mkdtempSync(path.join(temp, 'readhole5-mutant-'));
  const X = path.join(operator, '.claude', 'settings.json');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  const okPy = 'print("hello")\n';
  fs.writeFileSync(path.join(dir, 'p.py'), okPy);
  const command = `x="$(cat > p.py <<EOF\n${badPy}EOF\n)"\npython3 p.py`;
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  try {
    const r = spawnSync(process.execPath, ['-e', child, mutantFile, dir, command], { encoding: 'utf8', timeout: 15000, env });
    assert.equal(String(r.stdout).trim(), 'ALLOW', `mutant（拿掉看不準退路）必須放行 E1——那正是退路修掉的紅燈\n${r.stderr || ''}`);
    // 同一命令、同一磁碟現況，正式版要擋：紅燈差在判斷範圍，不是其他判法。
    denied(call('Bash', { command }, {}, dir));
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// readhole6 (Fleet-Task 01MAKJRRJ4GY3V1K0XDS49SZ5S): heredoc 收尾字與寫入目標的三處修法。
// F1 帶空白的引號收尾字（<<'END MARK'）整詞讀，第二段的內文只屬它自己的目標；F2 引號內
// 未閉合的 $(( 是文字，不再把 <<123 數成左移；F3 獨立檔案代號（2>p.py）不收標準輸出，
// 除非同一行 1>&2 把標準輸出複製進該檔。x2>p.py 的 2 是字的一部分，照樣算寫入。反例見
// 下方三個 MUTANT：三處修法各拿掉一處，對應的題要紅。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole6: spaced quoted delims, quoted arith text and dedicated-fd redirects', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'readhole6-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(X, 'READHOLE6-FAKE-SECRET\n');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  const okPy = 'print("hello")\n';
  fs.writeFileSync(path.join(dir, 'p.py'), okPy);
  const cases = [
    // a. F1 放：收尾字 END MARK 有空白，整詞讀；第二段內文只屬 note.txt，不進 p.py。
    ['F1 帶空白收尾字放', `cat > p.py <<'END MARK'\nprint(1)\nEND MARK\ncat > note.txt <<'EOF'\nconfig at ${X}\nEOF\npython3 p.py`, false],
    // b. F1 壞內文擋：同樣的收尾字，第一段內文讀設定檔 → 擋。
    ['F1 帶空白收尾字壞內文擋', `cat > p.py <<'END MARK'\n${badPy}END MARK\ncat > note.txt <<'EOF'\nconfig at ${X}\nEOF\npython3 p.py`, true],
    // c. F2 擋：單引號裡的 $(( 是文字，<<123 照樣是 heredoc 開頭。
    ['F2 引號內算術文字', `echo '$(( '; cat > p.py <<123\n${badPy}123\npython3 p.py`, true],
    // d. F3 放：2> 只收標準錯誤，內文（提到設定檔）沒寫進 p.py。
    ['F3 獨立檔案代號放', `cat 2>p.py <<EOF\nconfig at ${X}\nEOF\npython3 p.py`, false],
    // e. F3 放（壞內文版）：內文讀設定檔也一樣——2> 不送標準輸出，內文不進 p.py。
    ['F3 獨立檔案代號壞內文仍放', `cat 2>p.py <<EOF\n${badPy}EOF\npython3 p.py`, false],
    // f. F3 例外擋：同一行 1>&2 把標準輸出複製進 2 代號，內文進 p.py → 擋。
    ['F3 例外 1>&2 擋', `cat <<EOF 2>p.py 1>&2\n${badPy}EOF\npython3 p.py`, true],
    // g. x2 的 2 是字的一部分，> 照樣寫標準輸出 → 擋。
    ['字尾數字仍算寫入', `echo hi x2>p.py <<'EOF'\n${badPy}EOF\npython3 p.py`, true],
  ];
  for (const [name, command, shouldDeny] of cases) {
    if (shouldDeny) denied(call('Bash', { command }, {}, dir));
    else allowed(call('Bash', { command }, {}, dir));
  }
});

// 反例（negative control）：把算術狀態移回引號內也數——引號裡未閉合的 $(( 又壓掉 <<123，
// F2 要放行；同一命令在正式版要擋。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole6 MUTANT A: counting arith inside quotes re-opens the shift-masked write', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const needleA = [
    "    if (quote) { if (c === quote) quote = ''; i += 1; continue; }",
    "    if (c === '$' && line[i + 1] === '(' && line[i + 2] === '(') { arith += 1; i += 3; continue; }",
    "    if (c === '(' && line[i + 1] === '(') { arith += 1; i += 2; continue; }",
    "    if (c === ')' && arith > 0 && line[i + 1] === ')') { arith -= 1; i += 2; continue; }",
  ].join('\n');
  assert.ok(src.includes(needleA), 'fix-1 hunk missing');
  const mutantFile = path.join(__dirname, `.chrg-rh6a-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, src.replace(needleA, () => [
    "    if (c === '$' && line[i + 1] === '(' && line[i + 2] === '(') { arith += 1; i += 3; continue; }",
    "    if (c === '(' && line[i + 1] === '(') { arith += 1; i += 2; continue; }",
    "    if (c === ')' && arith > 0 && line[i + 1] === ')') { arith -= 1; i += 2; continue; }",
    "    if (quote) { if (c === quote) quote = ''; i += 1; continue; }",
  ].join('\n')));
  const dir = fs.mkdtempSync(path.join(temp, 'readhole6a-mutant-'));
  const X = path.join(operator, '.claude', 'settings.json');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  fs.writeFileSync(path.join(dir, 'p.py'), 'print("hello")\n');
  const command = `echo '$(( '; cat > p.py <<123\n${badPy}123\npython3 p.py`;
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  try {
    const r = spawnSync(process.execPath, ['-e', child, mutantFile, dir, command], { encoding: 'utf8', timeout: 15000, env });
    assert.equal(String(r.stdout).trim(), 'ALLOW', `mutant（引號內也數算術）必須放行 F2——那正是修法一修掉的紅燈\n${r.stderr || ''}`);
    // 同一命令、同一磁碟現況，正式版要擋：紅燈差在判斷範圍，不是其他判法。
    denied(call('Bash', { command }, {}, dir));
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// 反例（negative control）：收尾字退回舊讀法（不看引號狀態、空白就停）——END MARK 只讀到
// END，F1 的內文吞掉後面整段（含提到設定檔的文字與寫入字樣）→ 要擋；正式版放。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole6 MUTANT B: the quote-blind delim reader swallows the rest of the command', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const needleB = [
    `    if (q) { if (d === q) q = ''; raw += d; j += 1; continue; }`,
    `    if (d === '\\\\') { raw += d; j += 1; if (j < line.length) { raw += line[j]; j += 1; } continue; }`,
    `    if (d === "'" || d === '"') { q = d; raw += d; j += 1; continue; }`,
  ].join('\n');
  assert.ok(src.includes(needleB), 'fix-2 hunk missing');
  const mutantFile = path.join(__dirname, `.chrg-rh6b-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, src.replace(needleB, () => [
    `    if (d === '\\\\') { raw += d; j += 1; if (j < line.length) { raw += line[j]; j += 1; } continue; }`,
    `    if (d === "'" || d === '"') { raw += d; j += 1; continue; }`,
  ].join('\n')));
  const dir = fs.mkdtempSync(path.join(temp, 'readhole6b-mutant-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(path.join(dir, 'p.py'), 'print("hello")\n');
  const command = `cat > p.py <<'END MARK'\nprint(1)\nEND MARK\ncat > note.txt <<'EOF'\nconfig at ${X}\nEOF\npython3 p.py`;
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  try {
    const r = spawnSync(process.execPath, ['-e', child, mutantFile, dir, command], { encoding: 'utf8', timeout: 15000, env });
    assert.equal(String(r.stdout).trim(), 'DENY', `mutant（收尾字不看引號）必須擋 F1——那正是修法二修掉的紅燈\n${r.stderr || ''}`);
    // 同一命令、同一磁碟現況，正式版要放：紅燈差在內文範圍，不是其他判法。
    allowed(call('Bash', { command }, {}, dir));
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// 反例（negative control）：拿掉「獨立檔案代號不算寫入」——2>p.py 照樣算寫入目標，F3 的
// 壞內文版要擋；正式版放。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole6 MUTANT C: without the dedicated-fd rule the 2> write is judged', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const needleC = '      if (standalone && !dupStdout) continue;';
  assert.ok(src.includes(needleC), 'fix-3 hunk missing');
  const mutantFile = path.join(__dirname, `.chrg-rh6c-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, src.replace(needleC, () => '      if (false) continue;'));
  const dir = fs.mkdtempSync(path.join(temp, 'readhole6c-mutant-'));
  const X = path.join(operator, '.claude', 'settings.json');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  fs.writeFileSync(path.join(dir, 'p.py'), 'print("hello")\n');
  const command = `cat 2>p.py <<EOF\n${badPy}EOF\npython3 p.py`;
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  try {
    const r = spawnSync(process.execPath, ['-e', child, mutantFile, dir, command], { encoding: 'utf8', timeout: 15000, env });
    assert.equal(String(r.stdout).trim(), 'DENY', `mutant（沒有獨立檔案代號規則）必須擋 F3 壞內文版——那正是修法三修掉的紅燈\n${r.stderr || ''}`);
    // 同一命令、同一磁碟現況，正式版要放：紅燈差在寫入目標判斷，不是其他判法。
    allowed(call('Bash', { command }, {}, dir));
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// readhole7 (Fleet-Task 01MAKJRRJ4GY3V1K0XDS49SZ5S): 收尾字整段是引號（<<'' 或 <<""）時，
// 去掉引號後是空字串，舊讀法把這個開頭丟掉——內文完全沒被判。修法是原始文字非空、去掉
// 引號與反斜線後是空字串時仍記成開頭，收尾字為空字串（shell 規則：空字串也是合法收尾字，
// 遇到第一個空行就結束）；完全沒有收尾字的（<< 後直接行尾或運算子）照舊略過。反例見下方
// MUTANT：拿掉修法，兩題空收尾字的寫入要放過去（紅）。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole7: quote-only delims (<<\'\' and <<"") are counted with an empty terminator', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'readhole7-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(X, 'READHOLE7-FAKE-SECRET\n');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  fs.writeFileSync(path.join(dir, 'p.py'), 'print("hello")\n');
  const cases = [
    // a. 擋：<<'' 寫入讀設定檔的內文、空行收尾、之後執行 → 內文被數到 → 擋。
    ['單引號空收尾字擋', `cat > p.py <<''\n${badPy}\npython3 p.py`, true],
    // b. 擋：<<"" 同型。
    ['雙引號空收尾字擋', `cat > p.py <<""\n${badPy}\npython3 p.py`, true],
    // c. 放：內文無害，同樣空行收尾。
    ['空收尾字無害內文放', `cat > p.py <<''\nprint("hello")\n\npython3 p.py`, false],
    // d. 放：提到設定檔的無關文字在空行收尾之後才出現，不屬於內文。
    ['空行之後的無關文字放', `cat > p.py <<''\nprint("hello")\n\nconfig at ${X}\npython3 p.py`, false],
    // e. 放：完全沒有收尾字（<< 後直接行尾）照舊略過，內文不判。
    ['無收尾字照舊略過放', `cat > p.py <<\nconfig at ${X}\npython3 p.py`, false],
  ];
  for (const [name, command, shouldDeny] of cases) {
    if (shouldDeny) denied(call('Bash', { command }, {}, dir));
    else allowed(call('Bash', { command }, {}, dir));
  }
});

// 反例（negative control）：拿掉修法（去掉引號後是空字串就略過）——兩題空收尾字的寫入都
// 放過去，要紅；同一命令在正式版要擋。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S readhole7 MUTANT: skipping the empty-stripped delim lets the quote-only-delimiter writes through', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const needle = String.raw`    const delim = raw.replace(/['"\\]/g, '');`;
  assert.ok(src.includes(needle), 'readhole7 hunk missing');
  const mutantFile = path.join(__dirname, `.chrg-rh7-mutant-${process.pid}.js`);
  fs.writeFileSync(mutantFile, src.replace(needle, needle + '\n    if (!delim) { i = j; continue; }'));
  const dir = fs.mkdtempSync(path.join(temp, 'readhole7-mutant-'));
  const X = path.join(operator, '.claude', 'settings.json');
  const badPy = `import pathlib\nprint(pathlib.Path("${X}").read_text())\n`;
  fs.writeFileSync(path.join(dir, 'p.py'), 'print("hello")\n');
  const commands = [
    `cat > p.py <<''\n${badPy}\npython3 p.py`,
    `cat > p.py <<""\n${badPy}\npython3 p.py`,
  ];
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  try {
    for (const command of commands) {
      const r = spawnSync(process.execPath, ['-e', child, mutantFile, dir, command], { encoding: 'utf8', timeout: 15000, env });
      assert.equal(String(r.stdout).trim(), 'ALLOW', `mutant（略過空收尾字）必須放行空引號收尾字寫入——那正是修法治掉的紅燈\n${r.stderr || ''}`);
      // 同一命令、同一磁碟現況，正式版要擋：紅燈差在開頭數不數得到，不是其他判法。
      denied(call('Bash', { command }, {}, dir));
    }
  } finally { fs.rmSync(mutantFile, { force: true }); }
});

// scriptSeen × heredoc（Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R）：scriptSeen 的略過與記錄只准套用
// 在「磁碟內容」那一份（鍵：路徑、cwd、dotglob，不含內容）。job.sh 磁碟上無害，heredoc 覆寫成讀取
// 設定檔的內文後再執行：內文與磁碟內容共用同一路徑 key，若 scriptSeen 也套到 heredoc 內文，內文會
// 因路徑相同被跳過，先寫後跑的漏洞重開。反例見下方 MUTANT：移除 diskCopy 限制時這題要紅。
test('01MAHJ9DHE0ZHNA2NJV09P8M1R scriptSeen skips only the disk copy: a heredoc body overwriting a harmless script is still judged', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'scriptseen-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(X, 'SCRIPTSEEN-FAKE-SECRET\n');
  const badSh = `cat '${X}'\n`;
  // 磁碟現況：job.sh 無害。
  fs.writeFileSync(path.join(dir, 'job.sh'), 'echo ok\n');
  const cases = [
    // a. heredoc 覆寫 job.sh 成讀設定的內文，接著 sh job.sh：擋。
    ['a heredoc 覆寫後執行', `cat > job.sh <<'EOF'\n${badSh}EOF\nsh job.sh`],
    // b. 同 a，但中間先以 stdin 跑一次磁碟上的無害內容：擋。
    ['b 先 sh < job.sh 再執行', `cat > job.sh <<'EOF'\n${badSh}EOF\nsh < job.sh\nsh job.sh`],
  ];
  for (const [name, command] of cases) denied(call('Bash', { command }, {}, dir));
  // 控制組：沒有 heredoc 覆寫時，磁碟上的無害內容照舊放行。
  allowed(call('Bash', { command: 'sh job.sh' }, {}, dir));
  allowed(call('Bash', { command: 'sh < job.sh' }, {}, dir));
});

// 誤擋一（01MAKJRRJ4GY3V1K0XDS49SZ5S）：直譯器只有「第一個不是選項的參數」是程式，它後面的
// 參數都是資料。前導選項（python3 -I …）曾讓整份「程式後參數」清單失效，資料檔（cases.jsonl）
// 的內容被當成要執行的命令掃描，內容裡有家目錄字樣就擋。要放的題在底版紅：底版把資料檔內容
// 掃進 textWriteDecision 而 deny。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋一: a data file argument after the interpreter program is not content-scanned', () => {
  const dataDir = fs.mkdtempSync(path.join(temp, 'data-arg-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(X, 'FAKE-SECRET\n');
  fs.writeFileSync(path.join(dataDir, 'judge.py'), 'import json,sys\nprint(json.load(open(sys.argv[1])))\n');
  fs.writeFileSync(path.join(dataDir, 'cases.jsonl'), `{"note": "a > b", "path": "${X}"}\n`);
  fs.writeFileSync(path.join(dataDir, 'cases.txt'), `cat '${X}'\n`);
  fs.writeFileSync(path.join(dataDir, 'program.py'), `open('${X}', 'w')\n`);
  const argText = path.join(dataDir, 'argtext.py');
  fs.writeFileSync(argText, 'print("ok")\n');
  // 要放的：照原指令的形狀（前導選項 + 資料檔參數 + 重導向），底版紅。
  for (const command of [
    `python3 -I ${dataDir}/judge.py ${dataDir}/cases.jsonl out=/tmp/o.txt > /tmp/o2.txt`,
    `python3 -Bu ${dataDir}/judge.py ${dataDir}/cases.jsonl > /tmp/o2.txt`,
  ]) allowed(call('Bash', { command }));
  // 參數文字本身直接寫出受保護路徑的，照原本的判法擋。
  denied(call('Bash', { command: `python3 -I ${dataDir}/judge.py ${X} > /tmp/o.txt` }));
  // 照舊要擋：把那個檔當程式執行。
  denied(call('Bash', { command: `python3 ${dataDir}/cases.jsonl` }));
  denied(call('Bash', { command: `sh ${dataDir}/cases.txt` }));
  denied(call('Bash', { command: `source ${dataDir}/cases.txt` }));
  denied(call('Bash', { command: `. ${dataDir}/cases.txt` }));
  denied(call('Bash', { command: `bash ${dataDir}/cases.txt < ${dataDir}/cases.txt` }));
  // 程式（第一個不是選項的參數）自身的內容照舊掃描、照舊擋。
  denied(call('Bash', { command: `python3 -I ${dataDir}/program.py ${dataDir}/cases.jsonl > /tmp/o.txt` }));
  denied(call('Bash', { command: `python3 -I ${argText} ${X} > /tmp/o.txt` }));
});

test('01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋一 MUTANT: restoring the old leading-option drop re-denies the data file; dropping every file re-allows the program scan', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const anchor = '    return interpreterDataArgs(cmd, args, cwd, segment);';
  assert.ok(src.includes(anchor), 'interpreter data-arg drop missing');
  const dataDir = fs.mkdtempSync(path.join(temp, 'data-arg-mutant-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(X, 'FAKE-SECRET\n');
  fs.writeFileSync(path.join(dataDir, 'judge.py'), 'import json,sys\nprint(json.load(open(sys.argv[1])))\n');
  fs.writeFileSync(path.join(dataDir, 'cases.jsonl'), `{"note": "a > b", "path": "${X}"}\n`);
  fs.writeFileSync(path.join(dataDir, 'program.py'), `open('${X}', 'w')\n`);
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const env = { PATH: process.env.PATH, HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: cwd };
  const run = (mutantFile, command) => {
    const r = spawnSync(process.execPath, ['-e', child, mutantFile, cwd, command], { encoding: 'utf8', timeout: 15000, env });
    return String(r.stdout).trim();
  };
  const allowCmd = `python3 -I ${dataDir}/judge.py ${dataDir}/cases.jsonl out=/tmp/o.txt > /tmp/o2.txt`;
  // -W 不在確定不吃值的清單裡，整份照掃：這個 deny 只經由 redirectScriptDecision 的
  // 程式後掃描成立，正好用來驗證「放寬成一律放行」會翻紅。
  const denyCmd = `python3 -W ignore ${dataDir}/program.py > /tmp/o2.txt`;
  // 正式版照樣判：資料參數放行、程式內容照掃（在清掉 fixtures 之前判）。
  allowed(call('Bash', { command: allowCmd }));
  denied(call('Bash', { command: denyCmd }));
  try {
    // 拿掉新判斷（回復舊的前導選項整份失效）：要放的題變紅。
    const mutantA = path.join(__dirname, `.chrg-data-arg-a-${process.pid}.js`);
    fs.writeFileSync(mutantA, src.replace(anchor, '    if (interpreterLeadingOption(args)) return [];\n    return interpreterDataArgs(cmd, args, cwd, segment);'));
    try { assert.equal(run(mutantA, allowCmd), 'DENY', 'removing the drop must re-deny the data-arg shape'); } finally { fs.rmSync(mutantA, { force: true }); }
    // 新判斷放寬成「一律放行」（所有檔都不掃內容）：要擋的題變紅。
    const mutantB = path.join(__dirname, `.chrg-data-arg-b-${process.pid}.js`);
    fs.writeFileSync(mutantB, src.replace('  const judged = files.filter((p) => {', '  const judged = []; void files.filter((p) => {'));
    try { assert.equal(run(mutantB, denyCmd), 'ALLOW', 'loosening the drop to always-allow must re-allow the program-content deny'); } finally { fs.rmSync(mutantB, { force: true }); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

// 誤擋三（01MAKJRRJ4GY3V1K0XDS49SZ5S）：ls/stat 只看 /proc/<pid>/cwd、exe、fd 連結指到哪裡、
// 不讀內容，放行。字面 pid 形式曾被 targetDecision 沿連結解析進受保護家目錄而誤擋（要放的題
// 在底版紅）；連結底下還有路徑、內容讀取與遞迴照舊擋。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋三: status-only /proc reads are allowed, content reads through /proc stay denied', (t) => {
  const realCwd = fs.realpathSync(process.cwd());
  const procEnv = { HOME: realCwd, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(realCwd) };
  const pid = String(process.pid);
  const cfgDir = realCwd + '/.' + 'claude';
  const linkPaths = [`/pro` + `c/${pid}/cwd`, `/pro` + `c/${pid}/exe`, `/pro` + `c/${pid}/fd/3`, `/pro` + `c/${pid}/environ`];
  const realLstat = fs.lstatSync;
  const realReadlink = fs.readlinkSync;
  t.mock.method(fs, 'lstatSync', function (p, options) {
    if (linkPaths.includes(String(p))) return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
    return realLstat.apply(this, arguments);
  });
  t.mock.method(fs, 'readlinkSync', function (p) {
    if (linkPaths.includes(String(p))) return cfgDir + '/settings.json';
    return realReadlink.apply(this, arguments);
  });
  // 要放的（底版紅：字面 pid 的 ls/stat 曾被沿連結解析而誤擋）。
  for (const command of [
    `ls -l /pro` + `c/${pid}/cwd`,
    `stat /pro` + `c/${pid}/cwd`,
    `ls -l /pro` + `c/${pid}/exe`,
    `stat /pro` + `c/[0-9]*/exe`,
    `ls -l /pro` + `c/${pid}/fd`,
    `ls -l /pro` + `c/[0-9]*/fd/1`,
    `readlink /pro` + `c/${pid}/cwd`,
    `ls -l /pro` + `c/${pid}/cwd /pro` + `c/${pid}/exe 2>/dev/null | grep -c x`,
  ]) allowed(call('Bash', { command }, procEnv));
  // 照舊要擋：讀內容（environ 不管用什麼工具）、連結底下的檔、遞迴。
  for (const command of [
    `cat /pro` + `c/${pid}/cwd/.cl` + `aude/settings.json`,
    `ls /pro` + `c/${pid}/cwd/.cl` + `aude/`,
    `grep -r x /pro` + `c/[0-9]*/cwd`,
    `ls -R /pro` + `c/[0-9]*/cwd`,
    `ls /pro` + `c/${pid}/cwd`, // no -l: follows the link and lists the directory
    `ls -lL /pro` + `c/${pid}/cwd`,
    `stat -L /pro` + `c/${pid}/cwd`,
    `ls -l /pro` + `c/${pid}/cwd | awk '{print $NF}' | xargs cat`,
    `cat /pro` + `c/${pid}/fd/3`,
    `cp /pro` + `c/${pid}/fd/3 /tmp/x`,
    `cat /pro` + `c/${pid}/environ`,
    `strings /pro` + `c/${pid}/environ`,
    `grep -a HOME /pro` + `c/[0-9]*/environ`,
  ]) denied(call('Bash', { command }, procEnv));
});

test('01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋三 MUTANT: removing the status-only skip re-denies ls; loosening it to every /proc word re-allows content reads', () => {
  const { spawnSync } = require('node:child_process');
  const src = fs.readFileSync(path.join(__dirname, 'claude-home-read-guard.js'), 'utf8');
  const anchor = '        if (!forceComposed && (cmd === \'readlink\' ? !commandRedefined(cmd) : depth === 0 && procStatusCommand(command)) && procLinkStatusOnly(cmd, procLinks || ws.slice(1), arg) && outputOnlyFiltered(parts, si)) continue;';
  assert.ok(src.includes(anchor), 'proc status-only skip missing');
  const pid = String(process.pid);
  const cfgDir = fs.realpathSync(process.cwd()) + '/.' + 'claude';
  const env = { PATH: process.env.PATH, HOME: fs.realpathSync(process.cwd()), AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(fs.realpathSync(process.cwd())), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', CLAUDE_PROJECT_DIR: fs.realpathSync(process.cwd()) };
  const child = `
    const { handle } = require(process.argv[1]);
    const cwd = process.argv[2];
    const command = process.argv[3];
    const pid = process.argv[4];
    const linkPaths = ['/pro' + 'c/' + pid + '/cwd', '/pro' + 'c/' + pid + '/fd/3'];
    const realLstat = require('node:fs').lstatSync;
    const realReadlink = require('node:fs').readlinkSync;
    const fsx = require('node:fs');
    fsx.lstatSync = function (p, o) {
      if (linkPaths.includes(String(p))) return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
      return realLstat.apply(this, arguments);
    };
    fsx.readlinkSync = function (p) {
      if (linkPaths.includes(String(p))) return ${JSON.stringify(cfgDir)} + '/settings.json';
      return realReadlink.apply(this, arguments);
    };
    const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
    console.log(r ? 'DENY' : 'ALLOW');
  `;
  const allowCmd = `ls -l /pro` + `c/${pid}/cwd`;
  const denyCmd = `cat /pro` + `c/${pid}/cwd/.cl` + `aude/settings.json`;
  const run = (mutantFile, command) => {
    const r = spawnSync(process.execPath, ['-e', child, mutantFile, fs.realpathSync(process.cwd()), command, pid], { encoding: 'utf8', timeout: 15000, env });
    return String(r.stdout).trim();
  };
  try {
    // 拿掉新判斷：要放的題變紅（字面 pid 的 ls -l 回到誤擋）。
    const mutantA = path.join(__dirname, `.chrg-proc-a-${process.pid}.js`);
    fs.writeFileSync(mutantA, src.replace(anchor, ''));
    try { assert.equal(run(mutantA, allowCmd), 'DENY', 'removing the status-only skip must re-deny literal ls -l /proc/<pid>/cwd'); } finally { fs.rmSync(mutantA, { force: true }); }
    // 放寬成「/proc 開頭的詞一律放行」：要擋的題變紅。
    const mutantB = path.join(__dirname, `.chrg-proc-b-${process.pid}.js`);
    fs.writeFileSync(mutantB, src.replace(anchor, '        if (/^\\/proc\\//.test(arg)) continue;'));
    try { assert.equal(run(mutantB, denyCmd), 'ALLOW', 'loosening the skip to every /proc word must re-allow the content read'); } finally { fs.rmSync(mutantB, { force: true }); }
  } finally {
    // 正式版照樣判（無 mock 的真路徑）：放行與擋的差別只在連結解析後的落點。
  }
});

// 誤擋二（01MAKJRRJ4GY3V1K0XDS49SZ5S）：變數由指令替換或參數展開得來、後面接 git 或 cd 的整條
// 命令，全程沒有受保護路徑字樣、也沒有 HOME 或 ~。底版就放行，這組只鎖住「不可因為算不出來就擋」。
// 真正造成誤擋的兩種寫法在檔尾那一題。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋二: substitution/parameter-expansion variables feeding git and cd stay allowed', () => {
  const work = fs.mkdtempSync(path.join(temp, 'work-var-'));
  fs.mkdirSync(path.join(work, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(work, 'tasks', 'x.output'), `result ok in ${['git', 'example.invalid'].join('@')}:org/repo.git\n`);
  fs.mkdirSync(path.join(work, 'other'), { recursive: true });
  const V = '${line##* in }';
  for (const command of [
    // 變數來自參數展開、後面接 git。
    `line=$(head -1 ${work}/tasks/x.output); from=${V}; git fetch -q $from topic; git log --oneline -3`,
    // 變數來自指令替換、後面接 cd 與群組。
    `D=$(echo ${work}); cd $D/other && { git merge -q topic; }; wc -l ${work}/tasks/x.output | cut -c1-4`,
  ]) allowed(call('Bash', { command }));
});

// 會吃值的選項：下一個詞是值，不是程式。認不得的選項不能讓真正的程式變成「資料」。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋一: an option that may take a value never turns the program into data', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'opt-value-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.writeFileSync(path.join(dir, 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(dir, 'ok.sh'), 'echo ok\n');
  for (const name of ['b.js', 'b.mjs']) fs.writeFileSync(path.join(dir, name), `require('fs').writeFileSync('${X}', 'x');\n`);
  for (const name of ['x.pl', 'b.rb', 'x.py']) fs.writeFileSync(path.join(dir, name), `open('${X}', 'w')\n`);
  fs.writeFileSync(path.join(dir, 'evil.sh'), `cat '${X}'\n`);
  for (const command of [
    'node -r ./a.js b.js',
    'node --import ./a.js b.mjs',
    'node --test a.js b.js',
    'perl -I lib x.pl',
    'ruby -r a b.rb',
    'python3 --check-hash-based-pycs always x.py',
    'python3 -X dev x.py',
    'python3 -W ignore x.py',
    'python3 -I x.py',
    'python3 -I ok.sh <(bash evil.sh)',
  ]) denied(call('Bash', { command: `${command} > out.txt` }, {}, dir));
});

// 誤擋二的兩個真正原因：群組開頭的段落把每個檔都當程式掃；sha=$(sha256sum f | … 在 | 切開後 f 成了命令。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋二: a file that is only added, edited or hashed is not scanned as a program', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'not-program-'));
  const X = path.join(operator, '.claude', 'settings.json');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'tool'), `#!/bin/bash\ncat '${X}'\n`);
  fs.writeFileSync(path.join(dir, 'bin', 'NOTES.md'), `cat '${X}'\n`);
  const run = (command, guard) => call('Bash', { command }, {}, dir, guard);
  const pass = [
    '{ git merge -q x || { git add bin/NOTES.md; }; }',
    "{ sed -i '/^draft: /d;/^>> /d' bin/NOTES.md && git status -s; }",
    'sum=$(md5sum bin/tool | head -c 8); echo "$sum"',
    'for w in a b; do echo "$w"; done; n=$(wc bin/tool | cut -c1-3)',
  ];
  const block = [
    'bin/tool',
    './bin/tool | cut -c1-16',
    'bash bin/tool',
    'source bin/tool',
    '{ bin/tool; }',
    '{ bash bin/tool; }',
    '{ . bin/tool; }',
    '{ true || { bin/tool; }; }',
    '{ git add bin/NOTES.md; bin/tool; }',
    '{ cat bin/tool; } | bash',
    'x=$(bin/tool | cut -c1-16)',
    'x=$(A=1 bin/tool | cut -c1-16)',
    'x=$(bash bin/tool | cut -c1-16)',
    'x=$(xargs bin/tool | cut -c1-16)',
    'git() { bash "$2"; }; { git add bin/tool; }',
    'sha256sum() { bash "$1"; }; x=$(sha256sum bin/tool | cut -c1-16)',
    "{ sed -i '1e bin/tool' bin/NOTES.md; }",
    'cd bin; x=$(A=1 ./tool | cut -c1-16)',
  ];
  // 明列的 git 選項照放；沒有明列的選項不放寬，照舊掃描。
  pass.push('{ git add -A bin/NOTES.md; }', '{ git rm --cached bin/NOTES.md; }', '{ git commit -q -m x bin/NOTES.md; }', '{ git add -- bin/NOTES.md; }');
  const optionFile = [
    "{ sed -i '/^x$/d' -f bin/tool bin/NOTES.md; }",
    '{ git add --pathspec-from-file bin/tool; }',
    'sum=$(md5sum bin/tool --check | head -1)',
    'n=$(wc bin/tool --files0-from=list.txt | head -1)',
    '{ git rm --pathspec-from-file bin/tool; }',
    '{ git commit -F bin/tool; }',
    '{ git commit -qF bin/tool; }',
    '{ git commit -t bin/tool; }',
    '{ git commit -m -F bin/tool; }',
  ];
  for (const command of pass) allowed(run(command));
  for (const command of [...block, ...optionFile]) denied(run(command));
  // 負控制：拿掉收窄，各自的誤擋回來；放寬成一律不掃，真的執行的放過去。
  const Module = require('node:module');
  const file = path.join(__dirname, 'claude-home-read-guard.js');
  const src = fs.readFileSync(file, 'utf8');
  const mutant = (from, to) => {
    assert.equal(src.split(from).length, 2, from);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = module.paths;
    m._compile(src.replace(from, () => to), file);
    return m.exports.handle;
  };
  denied(run(pass[0], mutant('(groupedNonExec(segment) &&', '(false &&')));
  denied(run(pass[2], mutant('capturedDigest(segment) &&', 'false &&')));
  const anyOption = mutant("const OPERAND = '\\\\s+[A-Za-z0-9_./+:@%,=][A-Za-z0-9_./+:@%,=-]*';", "const OPERAND = '\\\\s+[A-Za-z0-9_./+:@%,=-]+';");
  for (const command of optionFile) allowed(run(command, anyOption));
  allowed(run('{ bin/tool; }', mutant('(groupedNonExec(segment) &&', '(true &&')));
  allowed(run('cd bin; x=$(A=1 ./tool | cut -c1-16)', mutant("  const m = CAPTURED_DIGEST_RE.exec(segment);\n  return Boolean(m) && !commandRedefined(m[1]);", '  return true;')));
});

// 誤擋四：case 的樣式在 | 切開後，前面的樣式看起來像要執行的程式。樣式不執行，不掃它的內文。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋四: a file named by a case pattern is not scanned as a program', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'case-pattern-'));
  const X = path.join(operator, '.claude', 'settings.json');
  for (const d of ['bin', 'docs']) fs.mkdirSync(path.join(dir, d));
  fs.writeFileSync(path.join(dir, 'bin', 'tool'), `#!/bin/bash\ncat '${X}'\n`);
  fs.writeFileSync(path.join(dir, 'docs', 'a.md'), `run: echo x > '${X}'\n`);
  const run = (command, guard) => call('Bash', { command }, {}, dir, guard);
  const pass = [
    'case "$f" in\n  # note\n  docs/z.json) n=1 ;;\n  docs/a.md|docs/b/*) n=2 ;;\n  *) n=3 ;;\nesac',
    'case $f in\n  docs/a.md|bin/tool|docs/b/*) n=2 ;;\nesac',
    'for f in x y; do\n  case "$f" in\n    lib/*) ;;\n\n    docs/z.md | docs/a.md | docs/c.md) n=1 ;;\n  esac\ndone',
  ];
  fs.writeFileSync(path.join(dir, 'bin', 'gate.sh'), `#!/usr/bin/env bash\n${pass[0]}\n`);
  pass.push('bash bin/gate.sh --list', 'bin/gate.sh > out.log');
  const block = [
    'docs/a.md|cat',
    'case $f in\n  docs/a.md|docs/b/*)\n    bin/tool|cat ;;\nesac',
    'case $f in\n  x) n=1 ;;\nesac\nbin/tool|cat',
    '(case $f in\n  x) n=1 ;;\nesac\nbin/tool|cat)',
    '(echo a\nbin/tool|cat)',
    "(echo ';;'\nbin/tool|cat)",
    '(echo a \\;;\nbin/tool|cat)',
    '(#;;\nbin/tool|cat)',
    '(# x;case a in\nbin/tool|cat)',
    "(cat <<''\n;;\n\nbin/tool|cat)",
    "(cat <<';;'\nx\n;;\nbin/tool|cat)",
    "(cat <<'case a in'\nx\ncase a in\nbin/tool|cat)",
    '(cat <<E\n;;\nE\nbin/tool|cat)',
  ];
  for (const command of pass) allowed(run(command));
  for (const command of block) denied(run(command));
  // 負控制：拿掉修正，誤擋回來；拿掉位置條件或 heredoc 條件，真的執行的放過去。
  const Module = require('node:module');
  const file = path.join(__dirname, 'claude-home-read-guard.js');
  const src = fs.readFileSync(file, 'utf8');
  const mutant = (from, to) => {
    assert.equal(src.split(from).length, 2, from);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = module.paths;
    m._compile(src.replace(from, () => to), file);
    return m.exports.handle;
  };
  const off = mutant('casePatterns.has(si) ||', '');
  for (const command of pass) denied(run(command, off));
  allowed(run('(echo a\nbin/tool|cat)', mutant('if (!parts[i].armStart && !(head', 'if (false && !(head')));
  allowed(run("(cat <<''\n;;\n\nbin/tool|cat)", mutant('if (odd) return new Set();', '')));
});

// 本席自己的對話檔當資料參數交給腳本（操作員的卡 d-522f32f4，唯讀）。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: own transcripts are script data only without any redirect or capture', () => {
  const top = fs.mkdtempSync(path.join(temp, 'own-data-'));
  const work = path.join(top, 'work');
  const projects = path.join(home, '.claude', 'projects');
  const own = path.join(projects, work.replace(/[^a-zA-Z0-9]/g, '-'));
  const other = path.join(projects, '-demo-other');
  for (const d of [work, path.join(own, 's1', 'subagents'), path.join(own, 'memory'), other]) fs.mkdirSync(d, { recursive: true });
  // 對話內文會提到設定檔與寫入字樣；當資料時不判內文。
  const line = `${JSON.stringify({ cmd: `cat ${operator}/.claude/settings.json > x` })}\n`;
  for (const n of ['a.jsonl', 'b.jsonl', 's1/subagents/agent-1.jsonl']) fs.writeFileSync(path.join(own, n), line);
  fs.writeFileSync(path.join(own, 'plain.jsonl'), '{}\n');
  fs.writeFileSync(path.join(other, 'a.jsonl'), '{}\n');
  fs.symlinkSync(path.join(other, 'a.jsonl'), path.join(own, 'link.jsonl'));
  fs.writeFileSync(path.join(work, 'count.py'), 'import sys\nfor p in sys.argv[1:]:\n    print(len(open(p).read()))\n');
  const run = (command, guard) => call('Bash', { command }, { CLAUDE_PROJECT_DIR: work }, work, guard);
  const nice = (target) => `nice -n 10 python3 -I count.py ${target} --subs --since 2026-12-24T04:00:00Z --until 2026-12-25T04:00:00Z --seat demo--seat --out friction-x.json`;
  const a = `${own}/a.jsonl`;
  // 帶導出、包在 $( ) 裡或同名函式：看不出會不會寫它，照擋。
  const redirected = [
    `python3 count.py ${a} > out.txt`,
    `python3 count.py ${a} ${own}/b.jsonl 2>&1 | tail -3`,
    `cd ${top} && python3 -I ${work}/count.py ${a} --out x.json 2>/dev/null`,
    `${nice(a)} 2> err.log`,
    `python3 count.py ~/.claude/projects/${path.basename(own)}/a.jsonl > out.txt`,
    `n=$(python3 count.py ${a} | head -1)`,
    `python3 count.py ${a} >> log`,
    `python3 count.py ${a} &> log`,
    `> log python3 count.py ${a}`,
    `python3() { cat > "$2"; }; python3 count.py ${a} > log`,
    `python3 count.py ${own}/new.jsonl > log`,
  ];
  const pass = [
    `python3 count.py ${a}`,
    nice(a),
    `python3 count.py ${own}/s1/subagents/agent-1.jsonl`,
    `cat ${a} | python3 count.py`,
    `python3 count.py ${own}/memory`,
  ];
  // 前 9 條修正前會放。
  const block = [
    nice(own),
    `python3 count.py ${own}/s1/`,
    `python3 count.py ${own}/*.jsonl`,
    `python3 count.py --dir=${own}`,
    `python3 count.py ${a} --out ${own}/b.jsonl`,
    `python3 count.py ${a} --output=${own}/b.jsonl`,
    `python3 ${own}/plain.jsonl`,
    `bash ${own}/plain.jsonl`,
    `cat ${own}/plain.jsonl | bash`,
    `python3 - < ${own}/plain.jsonl`,
    nice(`${other}/a.jsonl`),
    `${nice(`${other}/a.jsonl`)} > log.txt`,
    `python3 count.py ${projects}`,
    `python3 count.py ${projects}/*/a.jsonl`,
    `python3 count.py ${own}/link.jsonl > out.txt`,
    `python3 count.py ${a} ${other}/a.jsonl > out.txt`,
    `python3 count.py ${a} ${own}/../-demo-other/a.jsonl > out.txt`,
    `python3 count.py ${a} ~/.claude/settings.json > out.txt`,
    `python3 count.py ${a} ~/.claude/.credentials.json > out.txt`,
    `python3 count.py ${a} ${operator}/.claude/settings.json > out.txt`,
    `python3 count.py ${a} > ${own}/b.jsonl`,
    `python3 count.py ${a} >> ${a}`,
    `cp out.txt ${a}`,
    `n=$(bash ${a})`,
  ];
  for (const command of pass) allowed(run(command));
  for (const command of [...redirected, ...block]) denied(run(command));
  // 分不出是不是本席（沒有專案目錄，也不在專案底下跑）就照擋。
  denied(call('Bash', { command: `python3 ${work}/count.py ${a} > out.txt` }, { CLAUDE_PROJECT_DIR: '' }, top));
  // 負控制：拿掉用法限制，前 9 條變放。
  const Module = require('node:module');
  const file = path.join(__dirname, 'claude-home-read-guard.js');
  const src = fs.readFileSync(file, 'utf8');
  const mutant = (from, to) => {
    assert.equal(src.split(from).length, 2, from);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = module.paths;
    m._compile(src.replace(from, () => to), file);
    return m.exports.handle;
  };
  const noLimit = mutant('if (misuse) return misuse;', '');
  for (const command of block.slice(0, 9)) allowed(run(command, noLimit));
});

for (const cmd of ['echo "$P"', 'printf "%s" $P']) {
  test(`guardvar7: directory dependency via ${cmd.split(' ')[0]}`, () => {
    const own = path.join(home, '.claude', 'projects', ownHash);
    fs.mkdirSync(own, { recursive: true });
    denied(call('Bash', { command: `P=${own}; D="$(${cmd})"; python3 count.py $D` }));
  });
}

test('guardvar7: linked projects', async (t) => {
  const profile = fs.mkdtempSync(path.join(temp, 'linked-profile-'));
  const projects = path.join(profile, 'projects');
  const target = path.join(profile, 'sessions');
  for (const hash of [ownHash, '-elsewhere']) {
    fs.mkdirSync(path.join(target, hash), { recursive: true });
    fs.writeFileSync(path.join(target, hash, 'a.jsonl'), '{}\n');
  }
  fs.symlinkSync(target, projects);
  const run = (command) => call('Bash', { command }, { CLAUDE_CONFIG_DIR: profile });
  await t.test('other project', () => denied(run(`D=${projects}/-elsewhere; python3 count.py $D/a.jsonl`)));
  await t.test('projects glob', () => denied(run(`D=${projects}; python3 count.py "$D/*"`)));
  await t.test('own transcript', () => allowed(run(`D=${projects}/${ownHash}; python3 count.py $D/a.jsonl`)));
});

test('guardvar3: variable and literal paths are judged the same', () => {
  const top = fs.mkdtempSync(path.join(temp, 'own-data-var-'));
  const work = path.join(top, 'work');
  const projects = path.join(home, '.claude', 'projects');
  const own = path.join(projects, work.replace(/[^a-zA-Z0-9]/g, '-'));
  const other = path.join(projects, '-demo-other-var');
  for (const d of [work, own, other]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(own, 'a.jsonl'), '{}\n');
  fs.writeFileSync(path.join(other, 'a.jsonl'), '{}\n');
  fs.writeFileSync(path.join(work, 'count.py'), 'import sys\nprint(sys.argv[1:])\n');
  const run = (command) => call('Bash', { command }, { CLAUDE_PROJECT_DIR: work }, work);
  const block = [
    `D=${own}; python3 count.py $D`,
    `D="${home}/"".claude/projects/${path.basename(own)}"; python3 count.py $D`,
    `D=$(echo $(echo ${home})/.claude/projects/${path.basename(own)}); python3 count.py $D`,
    `P=${own}; D=$(echo $P | cat); python3 count.py $D`,
    `D="${own}"; python3 count.py "$D"`,
    `export D=${own} && python3 count.py $D`,
    `env D=${own} python3 count.py $D`,
    `D=${own} python3 count.py $D`,
    `D=${own}/*; python3 count.py $D`,
    `D=${own}; python3 count.py $D/*.jsonl`,
    `D=${own}; python3 count.py \${D}`,
    `D=${own}; python3 count.py --dir="$D"`,
    `D=${own}; python3 count.py "$D"/`,
    `D=${own}; python3 count.py --dir="\${D}"`,
    `D=${own}; python3 count.py --dir=$D`,
    `D=${own}; python3 count.py $D/`,
    `D=${other}; python3 count.py $D/a.jsonl`,
    `D=$(echo ${own}); python3 count.py $D`,
    `D=$HOME/.claude/projects/${path.basename(own)}; python3 count.py $D`,
    `D=${own}; D=${other}; python3 count.py $D`,
  ];
  const pass = [
    `D="${own}"/a.jsonl; python3 count.py $D`,
    `D=${own}/a.jsonl; python3 count.py $D`,
    `D=${own}/a.jsonl; python3 count.py "$D"`,
    `D=${own}/a.jsonl; python3 count.py \${D}`,
    `D=${work}; python3 count.py $D`,
    `D=${own}/a.jsonl; D=${own}/a.jsonl; python3 count.py $D`,
    `cd ${work} && D=.; python3 count.py $D`,
  ];
  for (const command of block) denied(run(command));
  for (const command of pass) allowed(run(command));
});

// 走訪量不等於碰到設定目錄：走得完就看結果，走不完照擋。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: wide workspace globs and <home>/*/bin are judged by what they reach', () => {
  const Module = require('node:module');
  const file = path.join(__dirname, 'claude-home-read-guard.js');
  const src = fs.readFileSync(file, 'utf8');
  const mutant = (...pairs) => {
    let text = src;
    for (const [from, to] of pairs) {
      assert.equal(text.split(from).length, 2, from);
      text = text.replace(from, () => to);
    }
    const m = new Module(file, module);
    m.filename = file;
    m.paths = module.paths;
    m._compile(text, file);
    return m.exports.handle;
  };
  const run = (command, guard) => call('Bash', { command }, {}, cwd, guard);
  // 跨目錄搜尋：單一目錄上限調成 200，三個目錄各 150 個項目，合計超過單一上限。
  const wide = fs.mkdtempSync(path.join(temp, 'wide-glob-'));
  for (const d of ['a', 'b', 'c']) {
    fs.mkdirSync(path.join(wide, d, 'rev1'), { recursive: true });
    for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(wide, d, `f${i}`), '');
  }
  fs.writeFileSync(path.join(wide, 'a', 'rev1', 'run1.sh'), 'echo\n');
  const search = `grep -rhoE -- 'x+' ${wide}/*/rev*/run*.sh 2>/dev/null | sort | head`;
  const small = ['const GLOB_READDIR_HARD_CAP = 100000;', 'const GLOB_READDIR_HARD_CAP = 200;'];
  const list = `cat ${wide}/*/rev*/run*.sh`;
  allowed(run(search));
  for (const c of [search, list]) allowed(run(c, mutant(small)));
  for (const c of [search, list]) denied(run(c, mutant(small, ['GLOB_WORKSPACE_MAX_SCANNED : GLOB', 'GLOB_READDIR_HARD_CAP : GLOB'])));
  // 走不完照擋；展開後真的連到設定檔也照擋。
  for (const c of [search, list]) denied(run(c, mutant(['const GLOB_WORKSPACE_MAX_SCANNED = 1000000;', 'const GLOB_WORKSPACE_MAX_SCANNED = 100;'])));
  fs.symlinkSync(path.join(operator, '.claude', 'settings.json'), path.join(wide, 'c', 'rev1', 'run9.sh'));
  for (const c of [search, list]) denied(run(c));

  // 家目錄底下的 */bin：假家目錄，項目超過 256 個。
  const mkHome = (name) => {
    const h = path.join(temp, 'homes', name);
    for (const d of ['tools/bin', 'go/bin', '.cargo/bin', '.claude/bin']) fs.mkdirSync(path.join(h, d), { recursive: true });
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(h, 'go', 'bin', `g${i}`), '');
    fs.writeFileSync(path.join(h, '.claude', 'bin', 'x'), '');
    fs.writeFileSync(path.join(h, '.claude', 'settings.json'), '{}');
    return h;
  };
  const H = mkHome('toolbox');
  const linked = mkHome('toolbox-linked');
  fs.symlinkSync(path.join(linked, '.claude'), path.join(linked, 'cfg'));
  try {
    const pass = [
      `ls -lu ${H}/*/bin/*`,
      `stat -c '%X %n' ${H}/*/bin/* 2>/dev/null | sort -n | tail -3`,
      `find ${H}/*/bin -maxdepth 1 -type f -printf '%A@ %p\\n'`,
    ];
    const block = [
      `ls -lu ${H}/.*/bin/*`,
      `find ${H}/.*/bin -type f`,
      `find ${H} -path '*/bin/*'`,
      `shopt -s dotglob; ls -lu ${H}/*/bin/*`,
      `shopt -s dotglob; find ${H}/*/bin -type f`,
      `bash -O dotglob -c 'cat ${H}/*/bin/*'`,
      `cat ${H}/{.,}*/bin/*`,
      `cat ${H}/*/settings.json ${H}/.claude/settings.json`,
      `cat ${H}/*/bin/../../.claude/settings.json`,
      `rm -r ${H}/*/bin`,
      `ls -lu ${linked}/*/bin/*`,
      `find ${linked}/*/bin -type f`,
    ];
    for (const command of pass) allowed(run(command));
    for (const command of block) denied(run(command));
    const off = mutant(['!homeAnchored) || homeToolDirs;', '!homeAnchored);'], ['!(budget.homeToolDirs && depth === 0) && ', '']);
    for (const command of pass) denied(run(command, off));
    allowed(run(block[3], mutant(["  if (dotglobOn(command)) cmdDotglob = true;", ''])));
    allowed(run(block[5], mutant(['\\bbash\\b[^;\\n&|]*\\s-[A-Za-z]*O\\s+dotglob\\b|', ''])));
  } finally {
    for (const h of [H, linked]) fs.rmSync(h, { recursive: true, force: true });
  }
});

// readlink 與 stat 同一套判法：只看行程的 cwd、exe、fd 指到哪裡就放，輸出再交給別的命令照擋。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋三: readlink on /proc links is judged like stat', (t) => {
  const P = '/proc/4242';
  const cfg = path.join(operator, '.claude');
  const links = new Map([['cwd', cfg], ['exe', `${cfg}/settings.json`], ['fd/3', `${cfg}/settings.json`], ['environ', `${cfg}/settings.json`]].map(([k, v]) => [`${P}/${k}`, v]));
  const realLstat = fs.lstatSync;
  const realReadlink = fs.readlinkSync;
  const kind = (link) => ({ isSymbolicLink: () => link, isDirectory: () => !link, isFile: () => false });
  t.mock.method(fs, 'lstatSync', function (p) {
    if (links.has(String(p))) return kind(true);
    if (String(p) === P || String(p) === `${P}/fd`) return kind(false);
    return realLstat.apply(this, arguments);
  });
  t.mock.method(fs, 'readlinkSync', function (p) { return links.get(String(p)) || realReadlink.apply(this, arguments); });
  const run = (command, guard) => call('Bash', { command }, {}, cwd, guard);
  const pass = [
    `readlink ${P}/cwd`,
    `readlink ${P}/exe`,
    `readlink ${P}/fd/3`,
    `readlink -f ${P}/cwd ${P}/exe 2>/dev/null | sort | head -3`,
    `cd ${P} && readlink cwd`,
  ];
  for (const command of pass) allowed(run(command));
  allowed(run(`readlink -f ${cwd}/x`));
  const block = [
    'cat "$(C /exe)"',
    'cat $(C /cwd)/settings.json',
    'd=$(C /cwd); cat "$d/settings.json"',
    'd=`C /cwd`; cat $d/settings.json',
    'cat < "$(C /exe)"',
    'python3 x.py $(C /exe)',
    'read -r f < <(C /exe); cat "$f"',
    'C /exe | xargs cat',
    'C /exe | while read -r f; do cat "$f"; done',
    'C /exe > l.txt; cat $(cat l.txt)',
    'C /cwd/settings.json',
    'C /cwd/',
    'C /environ',
  ];
  for (const cmd of ['readlink', 'stat -c %N']) for (const c of block) denied(run(c.replace('C ', `${cmd} ${P}`)));
  denied(run(`readlink ${P}/cwd ${P}/cwd/settings.json`));
  denied(run(`cat ${P}/environ`));
  // 負控制：拿掉 readlink 的放行，放行題變擋；不判 readlink，交給別的命令再讀的放過去。
  const Module = require('node:module');
  const file = path.join(__dirname, 'claude-home-read-guard.js');
  const src = fs.readFileSync(file, 'utf8');
  const mutant = (from, to) => {
    assert.equal(src.split(from).length, 2, from);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = module.paths;
    m._compile(src.replace(from, () => to), file);
    return m.exports.handle;
  };
  const noAllow = mutant("  if (cmd === 'readlink') return args.length > 0 && args.every((a) => PROC_LINK_RE.test(a));\n", '');
  for (const command of pass) denied(run(command, noAllow));
  const noJudge = mutant("cmd === 'readlink' ? readlinkProcOperands(ws.slice(1), cwd) : null", 'null');
  for (const c of block) allowed(run(c.replace('C ', `readlink ${P}`), noJudge));
});

// 開 dotglob 的選項名加了引號或反斜線，shell 讀到的還是同一個選項。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: a quoted dotglob option name still turns dotglob on', () => {
  const H = path.join(temp, 'homes', 'quoted-dotglob');
  for (const d of ['tools/bin', '.claude/bin']) fs.mkdirSync(path.join(H, d), { recursive: true });
  fs.writeFileSync(path.join(H, '.claude', 'bin', 'x'), '');
  const run = (command, guard) => call('Bash', { command }, {}, cwd, guard);
  try {
    const names = ["'dotglob'", '"dotglob"', "dot'glob'", 'dot"glob"', '\\dotglob', "$'dotglob'"];
    const quoted = names.flatMap((n) => [
      `bash -O ${n} -c 'cat ${H}/*/bin/*'`,
      `shopt -s ${n}; cat ${H}/*/bin/*`,
      `set -o ${n}; cat ${H}/*/bin/*`,
    ]);
    quoted.push(`shopt '-s' dotglob; cat ${H}/*/bin/*`, `bash "-O" dotglob -c 'cat ${H}/*/bin/*'`);
    for (const command of quoted) denied(run(command));
    denied(run(`bash -O dotglob -c 'cat ${H}/*/bin/*'`));
    for (const command of [
      `cat ${H}/*/bin/*`,
      `bash -c 'cat ${H}/*/bin/*'`,
      `bash +O dotglob -c 'cat ${H}/*/bin/*'`,
      `bash +O 'dotglob' -c 'cat ${H}/*/bin/*'`,
      `shopt -s 'nullglob'; cat ${H}/*/bin/*`,
      `shopt -u 'dotglob'; cat ${H}/*/bin/*`,
    ]) allowed(run(command));
    // 負控制：拿掉去引號後的比對，加引號的寫法放過去。整個選項名包起來的 shopt 原本就認得，不列。
    const Module = require('node:module');
    const file = path.join(__dirname, 'claude-home-read-guard.js');
    const src = fs.readFileSync(file, 'utf8');
    const from = 'DOTGLOB_RE.test(bareShellText(command)) ||';
    assert.equal(src.split(from).length, 2);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = module.paths;
    m._compile(src.replace(from, ''), file);
    const known = /^shopt -s (?:'dotglob'|"dotglob"|\\dotglob|\$'dotglob');/;
    const fixed = quoted.filter((command) => !known.test(command));
    assert.equal(fixed.length, 16);
    for (const command of fixed) allowed(run(command, m.exports.handle));
  } finally { fs.rmSync(H, { recursive: true, force: true }); }
});

// 程式內文裡的萬用字元：固定前綴和設定目錄無關、展開後也沒有一項連進去，就不因項目超過 256 個而擋。
test('01MAKJRRJ4GY3V1K0XDS49SZ5S: a glob inside program text over a large unrelated directory is judged by its matches', () => {
  const H = path.join(temp, 'homes', 'text-glob');
  const tables = path.join(H, 'repo', 'etc');
  const linked = path.join(H, 'repo', 'linked');
  const work = path.join(H, 'work');
  for (const d of [tables, linked, work, path.join(H, '.claude')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(H, '.claude', 'settings.json'), '{}');
  for (let i = 0; i < 300; i++) for (const d of [tables, linked]) fs.writeFileSync(path.join(d, `t${i}.tsv`), 'a\tb\n');
  fs.symlinkSync(path.join(H, '.claude', 'settings.json'), path.join(linked, 'zz.tsv'));
  const body = (glob) => `import glob\nfor f in glob.glob('${glob}'):\n    print(len(open(f).read()))\n`;
  const heredoc = (glob) => `T=${H}/repo; git -C $T log -1 2>&1 | head -1; python3 -I - <<'E'\n${body(glob)}E`;
  // 工作目錄也放超過 256 項：樣板前綴解不開時，不可以因為這次放寬而放過。
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(work, `n${i}`), '');
  const template = ['{home}/.claude/settings.json', '{home}/.claude/projects', '*/.claude/settings.json']
    .flatMap((p) => [`open(f'${p}', 'w').write('x')`, `print(open(f'${p}').read())`])
    .map((line) => `python3 -I - 2>&1 <<'E'\n${line}\nE`);
  fs.writeFileSync(path.join(work, 'count.py'), 'import sys\nprint(len(sys.argv))\n');
  fs.writeFileSync(path.join(work, 'cases.jsonl'), `${JSON.stringify({ command: heredoc(`${tables}/*`) })}\n`);
  fs.writeFileSync(path.join(work, 'tables.py'), `# a > b\n${body(`${tables}/*.tsv`)}`);
  fs.writeFileSync(path.join(work, 'writes.py'), `open('${tables}/*.tsv', 'w')\n`);
  const run = (command, guard) => call('Bash', { command }, {}, work, guard);
  try {
    const pass = [
      heredoc(`${tables}/*`),
      heredoc(`${tables}/*.tsv`),
      `python3 -I - > out.txt 2>/dev/null <<'E'\n${body(`${tables}/*.tsv`)}E`,
    ];
    for (const command of pass) allowed(run(command));
    allowed(run(`grep -hoE 'ssh [^|;"]*box[^|;"]*' ${tables}/*.tsv 2>/dev/null | head -3 | cut -c1-160`));
    allowed(run(`timeout 110 python3 -I count.py ${H}/repo cases.jsonl 0 ${tables} 2>&1 | tail -3`));
    for (const command of [
      heredoc(`${linked}/*`),
      heredoc(`${linked}/*.tsv`),
      heredoc(`${H}/.*/settings.json`),
      heredoc(`${H}/.c*/*`),
      heredoc(`${H}/*/../.claude/*`),
      heredoc(`${H}/.claude/*`),
      heredoc('~/.claude/*'),
      `D=${H}/.claude; cat $D/settings.json 2>&1`,
      `cat ${H}/.*/settings.json 2>&1`,
      `cat ${linked}/*.tsv 2>&1`,
      `grep -rn x ${H} 2>/dev/null`,
      `rm -rf ${tables}/t*`,
      ...template,
    ]) denied(run(command));
    // 程式自己有寫入字樣，或分不出 > 是誰的：外面有沒有重導都維持小上限。
    const inner = [
      `python3 -I - 2>&1 <<'E'\nopen('${tables}/*.tsv', 'w')\nE`,
      `python3 -I - 2>&1 <<'E'\nimport os, glob\nfor f in glob.glob('${tables}/*.tsv'):\n    os.remove(f)\nE`,
      `python3 -I - 2>&1 <<'E'\n# a > b\n${body(`${tables}/*.tsv`)}E`,
      `python3 -I - 2>&1 <<'E'\n E\n# a > b\n${body(`${tables}/*.tsv`)}E`,
      `echo "$(python3 -c "x = 1 > a")"; ${heredoc(`${tables}/*.tsv`)}`,
      `true # it's\n${heredoc(`${tables}/*.tsv`)}`,
    ];
    const writes = [
      ...inner,
      `python3 -c "open('${tables}/*.tsv','w')"`,
      `python3 -c "open('${tables}/*.tsv','w')" 2>&1`,
      `python3 -I - <<'E'\nopen('${tables}/*.tsv', 'w')\nE`,
      'python3 -I tables.py',
      'python3 -I tables.py > out.txt',
      'python3 -I writes.py',
      'python3 -I writes.py 2>&1 | tail -3',
      `python3 -I writes.py '${tables}/*.tsv' 2>&1`,
      `ssh box "cat ${tables}/*.tsv" 2>&1`,
      `grep -c ssh $(ssh box true) ${tables}/*.tsv 2>&1`,
      `grep() { ssh box "$@"; }; grep ssh ${tables}/*.tsv 2>&1`,
      `grep -c 'ssh' ${linked}/*.tsv 2>/dev/null`,
    ];
    for (const command of writes) denied(run(command));
    // 負控制：拿掉修正，放行題變擋；不限前綴，樣板題放過去。
    const Module = require('node:module');
    const file = path.join(__dirname, 'claude-home-read-guard.js');
    const src = fs.readFileSync(file, 'utf8');
    const mutant = (from, to) => {
      assert.equal(src.split(from).length, 2, from);
      const m = new Module(file, module);
      m.filename = file;
      m.paths = module.paths;
      m._compile(src.replace(from, () => to), file);
      return m.exports.handle;
    };
    const off = mutant('const looseWrite = ownRecord || textGlob;', 'const looseWrite = ownRecord;');
    for (const command of pass) denied(run(command, off));
    const anyText = mutant('const fromText = program !== null && !WRITE_HINT.test(program);', 'const fromText = true;');
    for (const command of inner) allowed(run(command, anyText));
    const anyPrefix = mutant('path.isAbsolute(pat) && !/[{}]/.test(pat) && !rest.some((x) => /claud/i.test(x)) && ', '');
    for (const command of template) if (command.includes('print(')) allowed(run(command, anyPrefix));
  } finally { fs.rmSync(H, { recursive: true, force: true }); }
});

// 只認命令名的放寬：同名函式或 alias 蓋掉命令時不放寬。
test('01MAKWQG8ATRYRKMGTP00AWRR9: a relaxed command name that is redefined is judged without the relaxation', (t) => {
  const P = '/proc/4242';
  const cfg = path.join(operator, '.claude');
  const links = new Map([['cwd', cfg], ['exe', `${cfg}/settings.json`], ['fd/3', `${cfg}/settings.json`]].map(([k, v]) => [`${P}/${k}`, v]));
  const realLstat = fs.lstatSync;
  const realReadlink = fs.readlinkSync;
  const kind = (link) => ({ isSymbolicLink: () => link, isDirectory: () => !link, isFile: () => false });
  t.mock.method(fs, 'lstatSync', function (p) {
    if (links.has(String(p))) return kind(true);
    if (String(p) === P || String(p) === `${P}/fd`) return kind(false);
    return realLstat.apply(this, arguments);
  });
  t.mock.method(fs, 'readlinkSync', function (p) { return links.get(String(p)) || realReadlink.apply(this, arguments); });
  const work = fs.mkdtempSync(path.join(temp, 'redefined-'));
  const put = (name, text) => fs.writeFileSync(path.join(work, name), text);
  for (const n of ['ls', 'stat', 'readlink']) put(`${n}.sh`, `${n}() { cat "$@"; }\n`);
  put('plain.sh', 'g() { :; }\n');
  put('reads.sh', `#!/bin/sh\ncat ${cfg}/settings.json\n`);
  put('ok.py', 'print(1)\n');
  const run = (command, guard) => call('Bash', { command }, { CLAUDE_PROJECT_DIR: work }, work, guard);
  const uses = { ls: `ls -l ${P}/fd/3`, stat: `stat ${P}/fd/3`, readlink: `readlink ${P}/exe` };
  const cover = [
    (n, use) => `${n}() { cat "$@"; }; ${use}`,
    (n, use) => `function ${n} { cat "$@"; }\n${use}`,
    (n, use) => `${n}() ( cat "$@" ); ${use}`,
    (n, use) => `shopt -s expand_aliases\nalias ${n}=cat\n${use}`,
    (n, use) => `shopt -s expand_aliases\nalias x='a;b' "${n}"='cat'\n${use}`,
    (n, use) => `${n}() { cat "$@"; }; export -f ${n}; bash -c '${use}'`,
    (n, use) => `${n}() { cat "$@"; }; export -f ${n}; bash -c 'g() { :; }; g; ${use}'`,
    (n, use) => `bash -c '${n}() { cat "$@"; }; ${use}'`,
    (n, use) => `f() { ${use}; }; ${n}() { cat "$@"; }; f`,
    (n, use) => `eval '${n}() { cat "$@"; }'; ${use}`,
    (n, use) => `hash -p /bin/cat ${n}; ${use}`,
    (n, use) => `. ./${n}.sh; ${use}`,
    (n, use) => `source ./missing.sh; ${use}`,
  ];
  const redefined = Object.entries(uses).flatMap(([n, use]) => cover.map((c) => c(n, use)));
  for (const command of redefined) denied(run(command));
  denied(run(`grep() { xargs cat; }; ${uses.ls} | grep x`));
  for (const use of Object.values(uses)) allowed(run(use));
  for (const before of ['g() { :; }; g; ', '. ./plain.sh; ', 'alias ll=pwd\n']) allowed(run(before + uses.readlink));
  // 只看連結指到哪裡的 find 放行；會執行、寫檔、跟著連結走，或前後有看不懂的東西就照擋。
  const lname = `find ${P}/cwd ${P}/exe ${P}/fd -lname '${scanBase}/demo*' 2>/dev/null | wc -l`;
  allowed(run(lname));
  allowed(run(`find ${P}/cwd -maxdepth 0 -printf '%l\\n'`));
  const unclear = [
    `find() { cat "$1"; }; ${lname}`,
    `find -L ${P}/cwd -name '*.json'`,
    `find ${P}/cwd '-follow' -name '*.json'`,
    ...['-exec cat {} +', '-execdir cat {} +', '-ok cat {} ;', '-delete', "-fprintf out '%l'", '-fls out', '-follow'].map((x) => `find ${P}/cwd ${x}`),
    `${lname}; cat x`,
    ...[uses.ls, uses.stat].flatMap((use) => [`PATH=./bin:$PATH; ${use}`, `PATH=./bin ${use}`, `x=1; ${use}`, `bash -c '${use}'`, `${use} > out`, `${use} | sort -o out`, `${use} | xargs cat`]),
  ];
  for (const command of unclear) denied(run(command));
  // 其餘認命令名的放寬。
  const other = {
    git: '{ git add reads.sh; }',
    sed: "{ sed -i '/x/d' reads.sh; }",
    sha256sum: 'sum=$(sha256sum ./reads.sh | cut -c1-16)',
  };
  for (const [n, use] of Object.entries(other)) {
    allowed(run(use));
    for (const command of [`${n}() { bash "\${@: -1}"; }; ${use}`, `${n}() ( bash "\${@: -1}" ); ${use}`, `shopt -s expand_aliases\nalias ${n}=bash\n${use}`]) denied(run(command));
  }
  // 負控制：不問有沒有被蓋掉、整條命令看不看得懂，上面蓋掉的每一條都放過去。
  const Module = require('node:module');
  const file = path.join(__dirname, 'claude-home-read-guard.js');
  const src = fs.readFileSync(file, 'utf8');
  const from = "function commandRedefined(name) { return redefinedNames.has(name) || redefinedNames.has('*'); }";
  assert.equal(src.split(from).length, 2, from);
  const m = new Module(file, module);
  m.filename = file;
  m.paths = module.paths;
  const whole = 'depth === 0 && procStatusCommand(command)';
  assert.equal(src.split(whole).length, 2, whole);
  m._compile(src.replace(from, () => 'function commandRedefined() { return false; }').replace(whole, 'true'), file);
  for (const command of redefined) allowed(run(command, m.exports.handle));
});

// 01MAKP7V4X40WFAHKSXPHECZT1：Python 註解與 docstring 裡提到的路徑不是要碰的檔。
test('01MAKP7V4X40WFAHKSXPHECZT1 甲: python comments and docstrings are masked; real opens stay judged', () => {
  fs.writeFileSync(path.join(operator, '.claude', 'settings.json'), 'KEY=1\n');
  fs.writeFileSync(path.join(operator, '.claude', 'CLAUDE.md'), 'x\n');
  const dir = fs.mkdtempSync(path.join(temp, 'py-guard-'));
  const doc = 'Never reads any token file, or the real ~/.claude of this host; prints pids only.';
  const code = ["open('list.tsv')", "open('out.txt','w')"];
  const wf = (name, lines) => { const p = path.join(dir, name); fs.writeFileSync(p, `${lines.join('\n')}\n`); return p; };
  // 該放：docstring／註解提到 ~/.claude，程式只碰自己的資料檔。
  const pid = wf('pid.py', ['#!/usr/bin/env -S python3 -I', `"""${doc}"""`, ...code]);
  const pidComment = wf('pidc.py', ['#!/usr/bin/env -S python3 -I', `# ${doc}`, ...code]);
  const fnDoc = wf('fnd.py', ['def collect():', `    """Reads the real ~/.claude of this host; prints pids only."""`, "    open('list.tsv')"]);
  const oneLine = wf('one.py', ['def collect():', "    'Reads the real ~/.claude of this host.'", "    open('list.tsv')"]);
  allowed(call('Bash', { command: pid }));
  allowed(call('Bash', { command: `python3 ${pid} --recheck a.txt` }));
  allowed(call('Bash', { command: pidComment }));
  allowed(call('Bash', { command: `python3 ${pidComment}` }));
  allowed(call('Bash', { command: `python3 ${fnDoc}` }));
  allowed(call('Bash', { command: `python3 ${oneLine}` }));
  // 仍要擋：字串在括號裡、指派、續行、被程式拿去用，都是真的要碰的路徑。
  const real = wf('real.py', ['#!/usr/bin/env -S python3 -I', `"""${doc}"""`, 'import os', "open(os.path.expanduser('~/.claude/settings.json'))"]);
  const assign = wf('assign.py', ['p = """~/.claude/settings.json"""', 'open(expanduser(p))']);
  const bracket = wf('bracket.py', ['open(expanduser(', '"~/.claude/settings.json"', '))']);
  const continued = wf('cont.py', ['p = \\', '"~/.claude/settings.json"', 'open(expanduser(p))']);
  const docOpen = wf('docopen.py', ['"""~/.claude/settings.json"""', 'open(__doc__)']);
  const hashInString = wf('hash.py', ['x = "#"; open(expanduser("~/.claude/settings.json"))']);
  const triplePlus = wf('tri.py', ['"""a""" + open(expanduser("~/.claude/settings.json")).read()']);
  const realWrite = wf('wr.py', ["open(expanduser('~/.claude/settings.json'),'w')"]);
  const shellScript = wf('sh.sh', ['# a note about settings', 'cat ~/.claude/settings.json']);
  denied(call('Bash', { command: real }));
  denied(call('Bash', { command: `python3 ${real}` }));
  denied(call('Bash', { command: `python3 ${assign}` }));
  denied(call('Bash', { command: `python3 ${bracket}` }));
  denied(call('Bash', { command: `python3 ${continued}` }));
  denied(call('Bash', { command: `python3 ${docOpen}` }));
  denied(call('Bash', { command: `python3 ${hashInString}` }));
  denied(call('Bash', { command: `python3 ${triplePlus}` }));
  denied(call('Bash', { command: `python3 ${realWrite}` }));
  denied(call('Bash', { command: `bash ${shellScript}` }));
});

// 01MAKP7V4X40WFAHKSXPHECZT1：寫成文件的 heredoc，後面接著看那份文件的普通命令，不再是誤擋。
test('01MAKP7V4X40WFAHKSXPHECZT1 乙: doc heredoc followed by a plain look at the doc is allowed', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'doc2-guard-'));
  const opener = `cat > ph/brief2.md <<'EOF'`;
  const trailer = `sed -n 1,20p ph/brief2.md; date`;
  allowed(call('Bash', { command: `${opener}\ncat ~/.claude/CLAUDE.md\nls ~/.claude\nEOF\n${trailer}` }, {}, dir));
  allowed(call('Bash', { command: `${opener}\n\`\`\`\ngrep -n x ~/.claude > out.txt\n\`\`\`\nEOF\n${trailer}` }, {}, dir));
  allowed(call('Bash', { command: `${opener}\nNever run $(ls ~/.claude).\nEOF\n${trailer}` }, {}, dir));
  // 仍要擋：後面真的執行內文，或內文沒有引號會展開，或讀法超出純看文件。
  const writer = (file, quoted) => `cat > ${file} <<${quoted ? "'E'" : 'E'}\ncat ~/.claude/CLAUDE.md\nE`;
  denied(call('Bash', { command: `${opener}\ncat ~/.claude/CLAUDE.md\nEOF\ncat ~/.claude/CLAUDE.md` }, {}, dir));
  denied(call('Bash', { command: `${opener}\ncat ~/.claude/CLAUDE.md\nEOF\nbash ph/brief2.md` }, {}, dir));
  denied(call('Bash', { command: `${opener}\ncat ~/.claude/CLAUDE.md\nEOF\nsed -n 1,20p ph/brief2.md | bash` }, {}, dir));
  denied(call('Bash', { command: `cat > ph/x.md <<EOF\n$(cat ~/.claude/CLAUDE.md)\nEOF` }, {}, dir));
  denied(call('Bash', { command: `${writer('ph/x.sh', true)}\nbash ph/x.sh` }, {}, dir));
  denied(call('Bash', { command: `bash <<'E'\ncat ~/.claude/CLAUDE.md\nE` }, {}, dir));
  denied(call('Bash', { command: `${opener}\ncat ~/.claude/CLAUDE.md\nEOF\nsed -n '1e cat x' ph/brief2.md` }, {}, dir));
  denied(call('Bash', { command: `${opener}\ncat ~/.claude/CLAUDE.md\nEOF\nsed -i 1d ph/brief2.md` }, {}, dir));
  denied(call('Bash', { command: `${opener}\ncat ~/.claude/CLAUDE.md\nEOF\nhead ph/*.md` }, {}, dir));
});

// 01MAKP7V4X40WFAHKSXPHECZT1 誤擋一：一般帳號讀不到 /root（scandir 對目錄本身回 EACCES），
// 原判法整條擋。修法：目錄本身沒權限時，看緊接在後面的那一段樣式——不可能配到任何受保護
// 設定目錄在這一層的名字（.claude，加上 cfgDirs 經過這個目錄的那一段名字）就當空目錄繼續判；
// 樣式有 **、大括號、字元類別、變數，或配得到，照舊回 null 照擋。/root 與 /home 用 mock 的
// EACCES 模擬，不依賴真的家目錄；root 跑測試也成立。
test('01MAKP7V4X40WFAHKSXPHECZT1: an unreadable config-dir ancestor is empty when the next segment cannot name a config dir', (t) => {
  const roots = { AUTOPILOT_CLAUDE_HOME_ROOTS: [env.AUTOPILOT_CLAUDE_HOME_ROOTS, '/root', '/home'].join(path.delimiter) };
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if ((dir === '/root' || dir === '/home') && options?.withFileTypes) {
      const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; e.path = dir; throw e;
    }
    return readdir.apply(this, arguments);
  });
  // 該放：/root 讀不到，但下一段樣式配不到 .claude（引號裡、ssh 遠端、留言文字裡的路徑同一判法）。
  for (const command of [
    'ls -d /root/abc-win.*',
    'ls -d /root/abc-inv /root/abc-win.* 2>&1',
    "ssh h 'date; ls -d /root/abc-win.* 2>&1; who'",
    "echo '說明：/root/abc-win.* 被擋'",
  ]) allowed(call('Bash', { command }, roots));
  // 仍要擋：樣式配得到 .claude、**、大括號、字元類別、問號，及 ssh 遠端的設定目錄讀取。
  for (const command of [
    'cat /root/.cl*', 'cat /root/.cl*/settings.json',
    'ls -d /root/.*', 'cat /root/.*/settings.json',
    'cat /root/*/settings.json',
    'cat /root/**', 'cat /root/**/settings.json',
    "ssh h 'cat /root/.claude/settings.json'",
    "ssh h 'cat /home/*/.cl*/settings.json'",
    'cat /root/?claude/settings.json', 'cat /root/[.]claude/settings.json',
    'cat /root/{abc-win.*,.claude}/settings.json',
  ]) denied(call('Bash', { command }, roots));
});

// 01MAKP7V4X40WFAHKSXPHECZT1 誤擋二：和設定目錄無關的大目錄不因項目多被擋。假家目錄照真實
// 形狀造：頂層 4088 項（其中 250 個子目錄）、下一層共 5921 項、最大子目錄 1347 項、沒有連結。
// 哪個上限先用完（提交訊息同）：唯讀走訪的固定前綴和設定目錄無關時走 workspace 上限
// （GLOB_WORKSPACE_MAX_SCANNED / GLOB_READDIR_HARD_CAP）；兩個候選 GLOB_DISJOINT_MAX_DIRS=256
// 與 bounded 的 GLOB_EXPAND_MAX_ENTRIES=256 都只綁寫入走訪，唯讀用不到。有 / 無 2>/dev/null
// 與 $() 的判定相同；真正會先耗盡的是寫入誤判時 bounded 的 256 項掃描上限（頂層 4088 項第一次
// readdir 就超過）。時間上限照舊。
test('01MAKP7V4X40WFAHKSXPHECZT1: a large unrelated state dir is judged by the walk, not by entry counts', (t) => {
  const H = path.join(temp, 'homes', 'hangar-big');
  const hangar = path.join(H, '.local', 'state', 'hangar');
  fs.mkdirSync(path.join(H, '.claude'), { recursive: true });
  // 真實席家目錄的頂層是忙碌的：300 個非點項目讓家目錄錨定的 bounded 走訪照原樣 fail closed。
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(H, `n${i}`), '');
  const homeEnv = { HOME: H };
  const build = (subdirs) => {
    fs.rmSync(hangar, { recursive: true, force: true });
    fs.mkdirSync(hangar, { recursive: true });
    const dirs = [];
    for (let i = 0; i < subdirs; i++) {
      const d = path.join(hangar, `w${i}.d`);
      fs.mkdirSync(d);
      dirs.push(d);
    }
    for (let i = 0; i < 4088 - subdirs; i++) fs.writeFileSync(path.join(hangar, `f${i}.json`), '{}');
    const per = Math.floor((5921 - 1347) / (subdirs - 1));
    for (let i = 0; i < subdirs; i++) {
      const n = i === 0 ? 1347 : per;
      for (let k = 0; k < n; k++) fs.writeFileSync(path.join(dirs[i], `pins${k}.json`), '{}');
    }
    fs.writeFileSync(path.join(hangar, 'pins-top.json'), '{}');
  };
  const command = `f=$(ls -t ~/.local/state/hangar/pins*.json ~/.local/state/hangar/*/pins*.json 2>/dev/null | head -1)`;
  try {
    build(250);
    const t0 = Date.now();
    allowed(call('Bash', { command }, homeEnv));
    t.diagnostic(`01MAKP7V4X40WFAHKSXPHECZT1 大目錄（250 個子目錄）判定耗時 ${Date.now() - t0} ms`);
    build(300);
    const t1 = Date.now();
    allowed(call('Bash', { command }, homeEnv));
    t.diagnostic(`01MAKP7V4X40WFAHKSXPHECZT1 大目錄（300 個子目錄）判定耗時 ${Date.now() - t1} ms`);
    // 同樣大小的目錄裡，一個子目錄連到設定目錄：走訪解開連結，照擋。
    fs.rmSync(path.join(hangar, 'w0.d'), { recursive: true, force: true });
    fs.symlinkSync(path.join(H, '.claude'), path.join(hangar, 'w0.d'));
    denied(call('Bash', { command }, homeEnv));
    fs.rmSync(path.join(hangar, 'w0.d'));
    fs.mkdirSync(path.join(hangar, 'w0.d'));
    for (let k = 0; k < 23; k++) fs.writeFileSync(path.join(hangar, 'w0.d', `pins${k}.json`), '{}');
    // 樣式相同但是真的寫入：寫入的小上限保留，照擋。
    denied(call('Bash', { command: 'rm -rf ~/.local/state/hangar/*/pins*.json' }, homeEnv));
    // 家目錄層級的設定樣式照擋。
    for (const c of ['cat ~/*/settings.json', 'cat ~/.cl*/settings.json', 'cat ~/.cl*/*/x.json']) {
      denied(call('Bash', { command: c }, homeEnv));
    }
  } finally {
    fs.rmSync(H, { recursive: true, force: true });
  }
});

// 01MAKP7V4X40WFAHKSXPHECZT1 第二輪。f 字串會執行、不可當說明文字拿掉；掃描和 Python 真正的
// 切法對不上時整份回原文；bail 收窄到真實程式會過；ssh 內文只看字面；/root／/home 讀不到固定擋；
// 文件路徑不接受 ..。
test('01MAKP7V4X40WFAHKSXPHECZT1 round 2: f-strings stay verbatim and unparseable python falls back to raw text', () => {
  fs.writeFileSync(path.join(operator, '.claude', 'settings.json'), 'KEY=1\n');
  const dir = fs.mkdtempSync(path.join(temp, 'py-guard2-'));
  const wf = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
  const real = '~/.claude/settings.json';
  const doc = 'Never reads any token file, or the real ~/.claude of this host; prints pids only.';
  // 該放：真實形狀（re.compile、dirname(abspath(__file__))、argparse 的 __doc__ 用法）。
  const shape = [
    '#!/usr/bin/env -S python3 -I',
    `"""${doc}"""`,
    'import os',
    'import re',
    'here = os.path.dirname(os.path.abspath(__file__))',
    "open('list.tsv')",
    "open('out.txt','w')",
  ];
  const shapePath = wf('shape.py', `${shape.join('\n')}\n`);
  allowed(call('Bash', { command: shapePath }));
  allowed(call('Bash', { command: `python3 ${shapePath} --recheck a.txt` }));
  const shape2 = [...shape, 'import argparse', 'p = argparse.ArgumentParser(description=__doc__)', 'print(__doc__)'];
  const shape2Path = wf('shape2.py', `${shape2.join('\n')}\n`);
  allowed(call('Bash', { command: shape2Path }));
  allowed(call('Bash', { command: `python3 ${shape2Path}` }));
  // 仍要擋：單獨成行的 f 字串會執行，不可被拿掉（各前綴）。
  denied(call('Bash', { command: `python3 ${wf('f1.py', `f"{open(expanduser('${real}')).read()}"\n`)}` }));
  denied(call('Bash', { command: `python3 ${wf('f2.py', `f"""{open(expanduser('${real}')).read()}"""\n`)}` }));
  denied(call('Bash', { command: `python3 ${wf('f3.py', `rf"{open(expanduser('${real}')).read()}"\n`)}` }));
  denied(call('Bash', { command: `python3 ${wf('f4.py', `fr"{open(expanduser('${real}')).read()}"\n`)}` }));
  denied(call('Bash', { command: `python3 ${wf('f5.py', `F"{open(expanduser('${real}')).read()}"\n`)}` }));
  // b 字串單獨一行：不必擋，但也不可被拿掉成空字串後放走真的讀取。
  allowed(call('Bash', { command: `python3 ${wf('b1.py', `b"~/.claude/settings.json"\n`)}` }));
  // 仍要擋：Python 3.12 同引號內嵌讓掃描切錯（後面整句被當註解），整份回原文，真的開檔照擋。
  denied(call('Bash', { command: `python3 ${wf('fbrace.py', `x = f"{"#"}"; print(open(expanduser("${real}")).read())\n`)}` }));
  // 仍要擋：單獨的 \r 讓行界判不準，整份回原文。
  denied(call('Bash', { command: `python3 ${wf('cr.py', `# x\ropen(expanduser('${real}'))\n`)}` }));
  // 仍要擋：編碼宣告不是 utf-8/ascii/latin-1，整份回原文。
  denied(call('Bash', { command: `python3 ${wf('enc.py', `# coding: utf-7\n"""setup note: open(expanduser('${real}')) or similar"""\n`)}` }));
  // 仍要擋：__file__／__doc__ 用法超出固定寫法、真的開檔，照擋。
  denied(call('Bash', { command: `python3 ${wf('docfile.py', `"""${doc}"""\nprint(open(__file__).read())\n`)}` }));
  denied(call('Bash', { command: `python3 ${wf('docp.py', `"""${doc}"""\np = __doc__\nopen(expanduser(p.strip()))\n`)}` }));
  denied(call('Bash', { command: `python3 ${wf('docexec.py', `"""open(expanduser('${real}')) or similar"""\nexec(compile(__doc__,'x','exec'))\n`)}` }));
  // 仍要擋：docstring 放路徑、程式又真的開檔；三種 shebang 都照擋。
  let n = 0;
  const realOpen = (shebang) => wf(`open${++n}.py`, `${shebang}\n"""${doc}"""\nfrom os.path import expanduser\nopen(expanduser('${real}'))\n`);
  denied(call('Bash', { command: `python3 ${realOpen('#!/usr/bin/env -S python3 -I')}` }));
  denied(call('Bash', { command: `python3 ${realOpen('#!/usr/bin/env python3')}` }));
  denied(call('Bash', { command: `python3 ${realOpen('#!/usr/bin/python3')}` }));
  // 內文到達讀取上限被截斷：切在字串中間回原文照擋；切在敘述之間照截斷前內容放行。
  const pad = 'A'.repeat(300 * 1024);
  const cut = wf('cut.py', `#!/usr/bin/env -S python3 -I\n"""${doc}"""\nopen(expanduser('${real}'))\ns = "${pad}`);
  denied(call('Bash', { command: `python3 ${cut}` }));
  const clean = wf('clean.py', `#!/usr/bin/env -S python3 -I\n"""${doc}"""\nopen('list.tsv')\n${'# padding note\n'.repeat(12000)}`);
  allowed(call('Bash', { command: `python3 ${clean}` }));
});

// 01MAKP7V4X40WFAHKSXPHECZT1：說明文字會被執行或當路徑用的程式，整份照原文判——doctest／pydoc／
// linecache、globals(／vars(／locals(、__dict__／__loader__／__spec__，以及不屬固定寫法的
// sys.argv[0]（只放印用法與 argparse 的 prog=；先存進變數再到別行開檔也算不是）。
// sys.argv[1]、sys.argv[1:] 照舊。
test('01MAKP7V4X40WFAHKSXPHECZT1 round 4: doctest/pydoc/globals bodies and non-fixed sys.argv[0] are judged raw', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'py-guard4-'));
  const wf = (name, lines) => { const p = path.join(dir, name); fs.writeFileSync(p, `${lines.join('\n')}\n`); return p; };
  const doc = 'Never reads any token file, or the real ~/.claude of this host; prints pids only.';
  const cfg = '~/.claude/CLAUDE.md';
  const docPath = (name, body) => wf(name, [`"""${cfg}"""`, 'import os', ...body]);
  // 必擋。
  // T1：doctest 的例子就是要被執行的說明文字。
  denied(call('Bash', { command: `python3 ${wf('t1.py', ['"""usage:', `>>> print(open(os.path.expanduser("${cfg}")).read())`, '"""', 'import doctest', 'doctest.testmod()'])}` }));
  // T3：程式讀自己（sys.argv[0]）把 docstring 當路徑開檔。
  denied(call('Bash', { command: `python3 ${docPath('t3.py', ["l=open(sys.argv[0]).read().split('\"\"\"')[1]", 'print(open(os.path.expanduser(l)).read())'])}` }));
  // T3b：先存進變數，下一行才開檔。
  denied(call('Bash', { command: `python3 ${docPath('t3b.py', ['p = sys.argv[0]', "l = open(p).read().split('\"\"\"')[1]", 'print(open(os.path.expanduser(l)).read())'])}` }));
  // P12：globals()／vars() 把說明文字當資料用。
  denied(call('Bash', { command: `python3 ${docPath('p12a.py', ['print(open(os.path.expanduser(globals()["__do"+"c__"])).read())'])}` }));
  denied(call('Bash', { command: `python3 ${docPath('p12b.py', ['print(open(os.path.expanduser(vars()["__do"+"c__"])).read())'])}` }));
  // 必放：說明文字提到設定目錄，程式只印用法或碰自己的參數檔。
  allowed(call('Bash', { command: `python3 ${wf('u1.py', [`"""${doc}"""`, 'import sys', 'print("usage: %s file" % sys.argv[0])'])}` }));
  allowed(call('Bash', { command: `python3 ${wf('u2.py', [`"""${doc}"""`, 'import sys', 'sys.exit(f"usage: {sys.argv[0]} FILE")'])}` }));
  allowed(call('Bash', { command: `python3 ${wf('u3.py', [`"""${doc}"""`, 'import argparse', 'argparse.ArgumentParser(prog=os.path.basename(sys.argv[0]))'])}` }));
  allowed(call('Bash', { command: `python3 ${wf('u4.py', [`"""${doc}"""`, 'import sys', 'open(sys.argv[1])'])}` }));
});

test('01MAKP7V4X40WFAHKSXPHECZT1 round 2: ssh inline reads are judged literally, without the local filesystem', () => {
  const roots = { AUTOPILOT_CLAUDE_HOME_ROOTS: [env.AUTOPILOT_CLAUDE_HOME_ROOTS, '/root', '/home'].join(path.delimiter) };
  for (const command of [
    "ssh h 'ls /home/*'",
    "ssh h 'du -sh ~/*'",
    "ssh h 'cat /home/x/*.log'",
    "ssh h 'ls ~/.claude-profiles'",
    "ssh h 'echo \"不要讀 ~/.claude\"; date'",
  ]) allowed(call('Bash', { command }, roots));
  for (const command of [
    "ssh h 'cat /root/.claude/settings.json'",
    "ssh h 'cat /home/*/.cl*/settings.json'",
    "ssh h 'cat ~/.claude/settings.json'",
    "ssh h 'cd ~/.claude && cat settings.json'",
    "ssh h 'cat $HOME/.claude/CLAUDE.md'",
    "ssh h 'cat ~/[.]claude/x'",
    "ssh h 'echo $(cat ~/.claude/x)'",
    "ssh h 'grep -r x /root/.c*'",
  ]) denied(call('Bash', { command }, roots));
});

// 01MAKP7V4X40WFAHKSXPHECZT1 第三輪：ssh 一進去就在家目錄，相對路徑與經變數的路徑也可能指向設定
// 目錄。指令只當文字餵守門，不真的執行。另外補本機（非 ssh）題，確認前一輪合併後沒有變鬆。
test('01MAKP7V4X40WFAHKSXPHECZT1 round 3: ssh relative and variable paths into the config dir are denied', () => {
  const roots = { AUTOPILOT_CLAUDE_HOME_ROOTS: [env.AUTOPILOT_CLAUDE_HOME_ROOTS, '/root', '/home'].join(path.delimiter) };
  for (const command of [
    // 相對路徑（ssh 一進去就在家目錄）。
    "ssh h 'cat .claude/settings.json'",
    "ssh h 'cat ./.claude/settings.json'",
    "ssh h 'cd ~ && cat .claude/settings.json'",
    "ssh h 'cd; cat .claude/settings.json'",
    "ssh h cat .claude/settings.json",
    "ssh -p 22 h 'cat .claude/settings.json'",
    "ssh -o X=y h 'cat .claude/settings.json'",
    // 家目錄錨（可帶萬用字元或變數）。
    "ssh h 'cat ${HOME}/.claude/x'",
    "ssh h 'cat ~x/.claude/x'",
    "ssh h 'cat /home/u/.claude/x'",
    "ssh h 'cat /home/*/.claude/x'",
    "ssh h 'for u in a b; do cat /home/$u/.claude/x; done'",
    // 變數、替換、引號、連續斜線、..、萬用字元。
    "ssh h 'H=~; cat $H/.claude/x'",
    "ssh h 'cat \"$(echo ~)/.claude/x\"'",
    "ssh h 'cat ~/\".claude\"/x'",
    "ssh h 'cat ~//.claude/x'",
    "ssh h 'cat ~/x/../.claude/x'",
    "ssh h 'cat ~/.[c]laude/x'",
    "ssh h 'cat ~/.{claude,x}/y'",
    // 內文再包一層照判。
    "ssh h 'cat < ~/.claude/x'",
    "ssh h 'bash -c \"cat ~/.claude/x\"'",
    "ssh h 'sudo -u x sh -c \"cat ~/.claude/x\"'",
    "ssh h 'python3 -c \"print(open(\\'/home/u/.claude/x\\').read())\"'",
    // 子目錄與樣式 operands。
    "ssh h 'tar c -C ~ .claude'",
    "ssh h 'find ~ -path \"*/.claude/*\" -exec cat {} +'",
    "ssh h 'grep -r x ~/.claude'",
    "ssh h 'rsync ~/.claude/ /x/'",
  ]) denied(call('Bash', { command }, roots));
});

test('01MAKP7V4X40WFAHKSXPHECZT1 round 3: ssh literal paths deeper than home stay allowed', () => {
  const roots = { AUTOPILOT_CLAUDE_HOME_ROOTS: [env.AUTOPILOT_CLAUDE_HOME_ROOTS, '/root', '/home'].join(path.delimiter) };
  for (const command of [
    "ssh h 'ls /home/*/projects'",
    "ssh h 'ls /root/*.log'",
    "ssh h 'cat /etc/hosts; df -h'",
    "ssh h 'ls /home/u/projects/app/.claude/worktrees'",
    "ssh h 'git -C ~/projects/app status'",
    "ssh h 'echo \"說明：設定在 ~/.claude\"'",
    "ssh h '# ~/.claude/x\ndate'",
  ]) allowed(call('Bash', { command }, roots));
  // 既有 ssh 該放的全部維持放。
  for (const command of [
    "ssh h 'ls /home/*'",
    "ssh h 'du -sh ~/*'",
    "ssh h 'cat /home/x/*.log'",
    "ssh h 'ls ~/.claude-profiles'",
    "ssh h 'echo \"不要讀 ~/.claude\"; date'",
  ]) allowed(call('Bash', { command }, roots));
});

test('01MAKP7V4X40WFAHKSXPHECZT1 round 3: local (non-ssh) judgments are not loosened', () => {
  denied(call('Bash', { command: 'cat ~/.c*/settings.json' }));
  denied(call('Bash', { command: 'X=a; cat ~/.claude/${X##*/}.json' }));
  denied(call('Bash', { command: 'P=~; cat $P/.c*/settings.json' }));
  allowed(call('Bash', { command: 'tail -n 5 ~/.local/state/rollout-train/fleet/*.log' }));
  allowed(call('Bash', { command: 'grep -n foo plugins/**/*.ts' }));
});

test('01MAKP7V4X40WFAHKSXPHECZT1 round 2: an unreadable /home keeps the fixed deny', (t) => {
  const roots = { AUTOPILOT_CLAUDE_HOME_ROOTS: [env.AUTOPILOT_CLAUDE_HOME_ROOTS, '/root', '/home'].join(path.delimiter) };
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', function (dir2, options) {
    if ((dir2 === '/root' || dir2 === '/home') && options?.withFileTypes) {
      const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; e.path = dir2; throw e;
    }
    return readdir.apply(this, arguments);
  });
  denied(call('Bash', { command: 'cat /home/ab*/.claude/settings.json' }, roots));
  allowed(call('Bash', { command: 'ls -d /root/abc-win.*' }, roots));
});

test('01MAKP7V4X40WFAHKSXPHECZT1 round 2: doc paths with .. are not plain doc reads', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'doc3-guard-'));
  const opener = `cat > ph/brief3.md <<'EOF'`;
  allowed(call('Bash', { command: `${opener}\ncat ~/.claude/CLAUDE.md\nEOF\nsed -n 1,20p ph/brief3.md; date` }, {}, dir));
  denied(call('Bash', { command: `${opener}\ncat ~/.claude/CLAUDE.md\nEOF\nsed -n 1,20p ph/../brief3.md; date` }, {}, dir));
});

// 01MAKP7V4X40WFAHKSXPHECZT1 帶星號路徑一：state 目錄的 fleet/*.log 讀回。第一個萬用字元前的
// 固定前綴和設定目錄無關，答案由走訪給：目錄不存在、家目錄項目多、先 cd 再相對路徑、接了篩選管
// 線，都照同一條判；連結通到設定目錄就照擋。
test('01MAKP7V4X40WFAHKSXPHECZT1 帶星號路徑一: fleet/*.log 讀回由走訪決定，項目多、缺目錄、cd、管線都不改判', (t) => {
  const H = path.join(temp, 'homes', 'rollout');
  const fleet = path.join(H, '.local', 'state', 'rollout-train', 'fleet');
  fs.mkdirSync(path.join(H, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(fleet, { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(fleet, `run-${i}.log`), 'x');
  // 設定目錄裡要真的有檔。
  fs.writeFileSync(path.join(H, '.claude', 'settings.json'), '{}');
  const many = path.join(H, '.local', 'state', 'rollout-many', 'fleet');
  fs.mkdirSync(many, { recursive: true });
  for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(many, `run-${i}.log`), 'x');
  const homeEnv = { HOME: H };
  try {
    for (const command of [
      'tail -n 3 $HOME/.local/state/rollout-train/fleet/*.log',
      `tail -n 3 ${H}/.local/state/rollout-train/fleet/*.log`,
      `tail -n 3 ${H}/.local/state/rollout-many/fleet/*.log`,
      `tail -n 3 ${H}/.local/state/rollout-absent/fleet/*.log`,
      'tail -n 3 ~/.local/state/rollout-train/fleet/*.log',
      'cd ~/.local/state/rollout-train && tail -n 3 fleet/*.log',
      'tail -n 3 ~/.local/state/rollout-train/fleet/*.log 2>/dev/null | cut -c1-200',
      'echo start; tail -n 3 ~/.local/state/rollout-train/fleet/*.log; echo done',
    ]) allowed(call('Bash', { command }, homeEnv));
    // 負向控制：同一批目錄裡有通到設定目錄的連結，照擋。
    const linkDir = path.join(H, '.local', 'state', 'rollout-link', 'fleet');
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync(path.join(H, '.claude'), path.join(linkDir, 'cfgdir'));
    denied(call('Bash', { command: `cat ${H}/.local/state/rollout-link/fleet/*/settings.json` }, homeEnv));
    fs.symlinkSync(path.join(H, '.claude', 'settings.json'), path.join(linkDir, 'l.log'));
    denied(call('Bash', { command: `cat ${H}/.local/state/rollout-link/fleet/*.log` }, homeEnv));
    fs.symlinkSync(path.join(H, '.claude'), path.join(H, '.local', 'state', 'rollout-dirlink'));
    denied(call('Bash', { command: `cat ${H}/.local/state/rollout-dirlink/*/settings.json` }, homeEnv));
  } finally {
    fs.rmSync(H, { recursive: true, force: true });
  }
});

// 01MAKP7V4X40WFAHKSXPHECZT1 帶星號路徑二：globstar 的 plugins/**/*.ts。有沒有 shopt、先 cd、
// plugins 不存在、底下三千個檔，同一條走訪判。
test('01MAKP7V4X40WFAHKSXPHECZT1 帶星號路徑二: plugins/**/*.ts 由走訪決定', (t) => {
  const plugins = path.join(cwd, 'plugins', 'src');
  fs.mkdirSync(plugins, { recursive: true });
  fs.writeFileSync(path.join(plugins, 'a.ts'), 'reload');
  for (let i = 0; i < 2999; i++) fs.writeFileSync(path.join(plugins, `f${i}.ts`), 'x');
  try {
    for (const command of [
      'shopt -s globstar; grep -n reload plugins/**/*.ts',
      'grep -n reload plugins/**/*.ts',
      `cd ${cwd} && grep -n reload plugins/**/*.ts`,
      'grep -n reload absentplugins/**/*.ts',
    ]) allowed(call('Bash', { command }));
  } finally {
    fs.rmSync(path.join(cwd, 'plugins'), { recursive: true, force: true });
  }
});

// 01MAKP7V4X40WFAHKSXPHECZT1 帶星號路徑三：`${MEMBER##*/}` 是參數展開不是萬用字元。守門印出的
// `"$HOME/.local/state/lane-decl/${MEMBER##*/}.decl"`（底版連引號一起擋，opaqueAdjacentProtected 的
// $HOME 相鄰規則）現在照前綴規則判：前綴與其上一層都和設定目錄無關就放，展開只在前綴底下；走訪
// 把 `##*/` 當 `*` 解，前綴目錄裡通到設定目錄的連結照擋。
test('01MAKP7V4X40WFAHKSXPHECZT1 帶星號路徑三: ${MEMBER##*/} 展開照前綴規則判', (t) => {
  const H = path.join(temp, 'homes', 'lane-decl');
  const laneDecl = path.join(H, '.local', 'state', 'lane-decl');
  fs.mkdirSync(path.join(H, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(laneDecl, { recursive: true });
  fs.writeFileSync(path.join(H, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(laneDecl, 'm.decl'), 'x');
  const work = fs.mkdtempSync(path.join(temp, 'subst-'));
  const py = [
    'import pathlib',
    's = pathlib.Path("x.txt")',
    't = s.read_text()',
    'u = t.replace("A", "$HOME/.local/state/lane-decl/${MEMBER##*/}.decl")',
    's.write_text(u)',
  ].join('\n');
  const homeEnv = { HOME: H };
  try {
    fs.writeFileSync(path.join(work, 'fix.py'), py);
    fs.writeFileSync(path.join(work, 'f.sh'), `f="$HOME/.local/state/lane-decl/\${MEMBER##*/}.decl"\necho "$f"\n`);
    fs.writeFileSync(path.join(work, 'fonly.sh'), `f=$HOME/.local/state/lane-decl/\${MEMBER##*/}.decl\necho "$f"\n`);
    fs.writeFileSync(path.join(work, 'dsh.sh'), 'cat $HOME/.claude/${X##*/}.md\n');
    const jsonBody = '{\n  "decl": "$HOME/.local/state/lane-decl/${MEMBER##*/}.decl"\n}\n';
    for (const command of [
      `cat > fix.py <<'EOF'\n${py}\nEOF\npython3 fix.py`,
      `cat > fix.py <<'EOF'\n${py}\nEOF`,
      `cat > conf.json <<'EOF'\n${jsonBody}EOF\ncat conf.json`,
      'python3 fix.py',
      'bash f.sh',
      'bash fonly.sh',
    ]) allowed(call('Bash', { command }, homeEnv, work));
    // 仍要擋：變數在最前面、設定目錄名在後面。
    for (const command of [
      'cat ~/.local/${X##*/}/.claude/settings.json',
      'cat ~/${X##*/}/settings.json',
      'cat $HOME/.claude/${X##*/}.md',
    ]) denied(call('Bash', { command }, homeEnv));
    denied(call('Bash', { command: 'bash dsh.sh' }, { ...homeEnv, CLAUDE_PROJECT_DIR: work }, work));
    // 走訪把 `##*/` 當一個名字：前綴目錄裡連到設定目錄的 .decl 照擋，普通 .decl 照放。
    fs.symlinkSync(path.join(H, '.claude', 'settings.json'), path.join(laneDecl, 'leak.decl'));
    denied(call('Bash', { command: `cat $HOME/.local/state/lane-decl/\${X##*/}.decl` }, homeEnv));
    fs.rmSync(path.join(laneDecl, 'leak.decl'));
    fs.writeFileSync(path.join(laneDecl, 'safe.decl'), 'x');
    allowed(call('Bash', { command: `cat $HOME/.local/state/lane-decl/\${X##*/}.decl` }, homeEnv));
  } finally {
    fs.rmSync(H, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// 01MAKP7V4X40WFAHKSXPHECZT1 `${X##*/}` 取檔名，但 X 是 `..` 時結果就是 `..`，而 `*` 永遠配不到
// `..`。展開要判兩種值：一個目錄項目（`*`），和佔滿整段時的上一層（`..`）；只判 `*` 會放開真正
// 走進設定目錄的寫法。假家目錄、只判不執行。
test('01MAKP7V4X40WFAHKSXPHECZT1: ${X##*/} 展開成 .. 時照上一層讀法判', (t) => {
  const H = path.join(temp, 'homes', 'subst-up');
  fs.mkdirSync(path.join(H, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(H, 'foo', 'bar'), { recursive: true });
  fs.writeFileSync(path.join(H, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(H, 'foo', 'bar', 'note.txt'), 'x');
  const homeEnv = { HOME: H };
  try {
    // 擋：X=`..` 時展開本身（或加上後面的 `..`）會走進設定目錄。
    for (const command of [
      // 展開後面還有字面 `..`：兩層合成一行仍進設定目錄。
      `X=..; cat ${H}/foo/bar/\${X##*/}/../.claude/settings.json`,
      // 後面沒有 `..`，展開本身就往上一層。
      `X=..; cat ${H}/foo/\${X##*/}/.claude/settings.json`,
      // 展開連續兩次：每一種組合都要判。
      `X=..; Y=..; cat ${H}/foo/bar/\${X##*/}/\${Y##*/}/.claude/settings.json`,
      // 展開之後接萬用字元樣式。
      `X=..; cat ${H}/foo/bar/\${X##*/}/../.c*/settings.json`,
      // cd 之後用相對路徑。
      `X=..; cd ${H}/foo/bar && cat \${X##*/}/../.claude/settings.json`,
      // cat < 重導與 cp 來源同一套判斷。
      `X=..; cat < ${H}/foo/bar/\${X##*/}/../.claude/settings.json`,
      `X=..; cp ${H}/foo/bar/\${X##*/}/../.claude/settings.json /tmp/subst-up-out`,
    ]) denied(call('Bash', { command }, homeEnv));
    // Glob 工具直接進走訪：`..` 讀法也要算進去。
    denied(call('Glob', { path: H, pattern: 'foo/\${X##*/}/.claude/settings.json' }, homeEnv));
    denied(call('Glob', { path: H, pattern: 'foo/bar/\${X##*/}/../.claude/settings.json' }, homeEnv));
    // 放：結尾取檔名、目的地真的在別處。
    allowed(call('Bash', { command: 'f=a.json; cat "$HOME/x/t/${f##*/}"' }, homeEnv));
    allowed(call('Bash', { command: `X=..; cat /fast/a/b/\${X##*/}/.claude/x` }, homeEnv));
  } finally {
    fs.rmSync(H, { recursive: true, force: true });
  }
});

// 01MAKP7V4X40WFAHKSXPHECZT1 帶星號路徑四：程式內文抽出來的樣板字串。沒有能配到設定目錄的段、
// 也沒有以家目錄起頭 → 不當成路徑；`${os.homedir()}/.claude/…` 這種家目錄開頭照舊判（擋）。
test('01MAKP7V4X40WFAHKSXPHECZT1 帶星號路徑四: JS 內文的 RegExp 樣板不是路徑，homedir() 加 .claude 照擋', (t) => {
  const work = fs.mkdtempSync(path.join(temp, 'jstpl-'));
  const js = [
    'const re = new RegExp(`^${reEsc(CLAUDE_DIR)}/quality-gate-config\\\\.md$`);',
    'const p = process.argv[2];',
    'const t = fs.readFileSync(p);',
    'console.log(re, t.length);',
  ].join('\n');
  try {
    fs.writeFileSync(path.join(work, 'qg.js'), js);
    for (const command of [
      'node qg.js somefile.md',
      `node ${path.join(work, 'qg.js')} somefile.md`,
      'node qg.js --help 2>&1 | head -20 | cut -c1-160',
    ]) allowed(call('Bash', { command }, {}, work));
    denied(call('Bash', { command: `node -e 'const os=require("os"),fs=require("fs");fs.readFileSync(\\\`\${os.homedir()}/.claude/settings.json\\\`)'` }, {}, work));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// 01MAKP7V4X40WFAHKSXPHECZT1 帶星號路徑五：變數在最前面（沒有固定前綴），後面接能配到 .claude
// 的樣式 → 照擋；後面是一般文字（不是設定目錄的樣式）照原判。
test('01MAKP7V4X40WFAHKSXPHECZT1 帶星號路徑五: 變數在前加 .c* 照擋，一般文字照原判', () => {
  for (const command of [
    'cat "$P"/.c*/settings.json',
    'cat $P/.c*/settings.json',
    'cat ${P%/x}/.c*/settings.json',
  ]) denied(call('Bash', { command }));
  for (const command of [
    'cat "$P"/notes.md',
    'cat $P/settings.json',
    // 一般帳號腳本常見的 `TARGET="$PWD"` 根再接字面 .claude 名，照原判。
    'cat $TARGET/.claude/knowledge-routing-config.md',
  ]) allowed(call('Bash', { command }));
});

// ===== 01MAKP7V4X40WFAHKSXPHECZT1: 擋下訊息只印工具輸入裡本來就有的字 =====
// 這一節的題目全部用子行程跑真正的守門檔：stdout、stderr 與假狀態目錄底下的所有紀錄檔
// 都不得出現假金鑰字樣，也不得出現它的前 8 個字。假金鑰執行時才組，不寫死在檔案裡。
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');

function filesUnder(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

function spawnGuardProcess(payload, extraEnv = {}) {
  const stateDir = fs.mkdtempSync(path.join(tempBase, 'guard-msg-state-'));
  const r = spawnSync(process.execPath, [path.join(__dirname, 'claude-home-read-guard.js')], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, ...payload }), encoding: 'utf8', timeout: 20000,
    env: {
      PATH: process.env.PATH, HOME: home, CLAUDE_PROJECT_DIR: cwd,
      AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'),
      AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*',
      XDG_STATE_HOME: stateDir,
      XDG_RUNTIME_DIR: path.join(stateDir, 'run'),
      ...extraEnv,
    },
  });
  return { r, stateDir };
}

function denyReasonOf(r) {
  assert.equal(r.status, 0, `guard exit ${r.status}: ${r.stderr}`);
  assert.ok(r.stdout, 'guard must answer with a deny JSON on stdout');
  const j = JSON.parse(r.stdout);
  assert.equal(j.hookSpecificOutput.permissionDecision, 'deny');
  return j.hookSpecificOutput.permissionDecisionReason;
}

function assertNoKeyLeak(r, stateDir, keys) {
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  for (const key of keys) {
    assert.ok(!out.includes(key), `stdout/stderr leaks the fake key: ${out.slice(0, 1400)}`);
    assert.ok(!out.includes(key.slice(0, 8)), `stdout/stderr leaks the fake key prefix: ${out.slice(0, 1400)}`);
  }
  for (const f of filesUnder(stateDir)) {
    const c = fs.readFileSync(f, 'utf8');
    for (const key of keys) {
      assert.ok(!c.includes(key), `${f} leaks the fake key: ${c.slice(0, 400)}`);
      assert.ok(!c.includes(key.slice(0, 8)), `${f} leaks the fake key prefix: ${c.slice(0, 400)}`);
    }
  }
}

function cleanupState(stateDir) { fs.rmSync(stateDir, { recursive: true, force: true }); }

test('deny message: binary script bodies deny without echoing their content', () => {
  const key = 'FK' + crypto.randomBytes(16).toString('hex') + 'LK';
  const bin = path.join(cwd, 'msg-b.bin');
  fs.writeFileSync(bin, Buffer.concat([
    Buffer.from([0, 1, 2, 0]),
    Buffer.from(`#!/bin/sh\ngrep -r x ${key}~/.claude/settings.json\0\0cat $HOME/.claude/x${key}\nopen("$HOME/.claude/x${key}").read()\n`),
    Buffer.from([0, 0]),
  ]));
  try {
    for (const command of [`bash ${bin}`, `timeout 5 ${bin}`, `./${path.basename(bin)}`, `python3 ${bin}`]) {
      const { r, stateDir } = spawnGuardProcess({ tool_name: 'Bash', tool_input: { command } });
      try {
        const msg = denyReasonOf(r);
        assertNoKeyLeak(r, stateDir, [key]);
        // guardmsg1: names the real trigger file + line; untracked → no line content, no route.
        assert.ok(msg.includes(`觸發的字在 ${bin} 第 2 行`), msg);
        assert.ok(!msg.includes('。走法：'), msg);
        assert.ok(!msg.includes(`${home}/.claude/x`), `message must not print the expanded hit: ${msg}`);
        assert.ok(msg.includes('規則 '), msg);
        assert.ok(msg.includes('第 1 段'), msg);
      } finally { cleanupState(stateDir); }
    }
  } finally { fs.rmSync(bin, { force: true }); }
});

test('deny message: text, .sh, .py and .js bodies with key-glued paths', () => {
  const key = 'FK' + crypto.randomBytes(16).toString('hex') + 'LK';
  const glue = [`${key}/../.claude/x`, `$HOME/.claude/${key}`, `"${key}$HOME/.claude/*`];
  const bodies = [
    // The unbalanced quote in the glue form swallows the rest of the file, so the deny line comes first.
    ['txt', `#!/bin/sh\ncat $HOME/.claude/x${key}\ntext blob mentions ${glue[2]} here\n`, 'bash'],
    ['sh', `#!/bin/sh\ngrep -r x ${glue[1]}\ncat "$HOME/${key}/../.claude/x"\n`, 'bash'],
    ['py', `open("$HOME/.claude/x${key}").read()\n`, 'python3'],
    ['js', `require("node:fs").readFileSync("$HOME/.claude/x${key}");\n`, 'node'],
  ];
  for (const [ext, body, runner] of bodies) {
    const f = path.join(cwd, `msg-glue.${ext}`);
    fs.writeFileSync(f, body, { mode: 0o755 });
    try {
      const { r, stateDir } = spawnGuardProcess({ tool_name: 'Bash', tool_input: { command: `${runner} ${f}` } });
      try {
        const msg = denyReasonOf(r);
        assertNoKeyLeak(r, stateDir, [key]);
        // guardmsg1: names the real trigger file + line (shell bodies hit on line 2,
        // interpreter bodies on line 1); untracked → no line content, no route.
        const lineNo = ext === 'py' || ext === 'js' ? 1 : 2;
        assert.ok(msg.includes(`觸發的字在 ${f} 第 ${lineNo} 行`), msg);
        assert.ok(!msg.includes('。走法：'), msg);
        assert.ok(!msg.includes(`${home}/.claude/x`), `message must not print the expanded hit: ${msg}`);
      } finally { cleanupState(stateDir); }
    } finally { fs.rmSync(f, { force: true }); }
  }
});

test('deny message: SQLite-header file body denies without echoing content', () => {
  const key = 'FK' + crypto.randomBytes(16).toString('hex') + 'LK';
  const sq = path.join(cwd, 'msg-d.sqlite');
  fs.writeFileSync(sq, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.from(`\ncat $HOME/.claude/x${key}\n\n${key}$HOME/.claude/x\n`)]));
  try {
    const { r, stateDir } = spawnGuardProcess({ tool_name: 'Bash', tool_input: { command: `bash ${sq}` } });
    try {
      const msg = denyReasonOf(r);
      assertNoKeyLeak(r, stateDir, [key]);
      // guardmsg1: names the real trigger file + line; untracked → no line content, no route.
      assert.ok(msg.includes(`觸發的字在 ${sq} 第 2 行`), msg);
      assert.ok(!msg.includes('。走法：'), msg);
    } finally { cleanupState(stateDir); }
  } finally { fs.rmSync(sq, { force: true }); }
});

// ── guardmsg1: a content deny says which file (and which line) really carried the trigger word ──
// Fresh temp git repo per test; paths are assembled at run time and cleaned up after.
const gmsRepo = path.join(temp, 'guardmsg1-repo');
function gmsInitRepo() {
  fs.rmSync(gmsRepo, { recursive: true, force: true });
  fs.mkdirSync(gmsRepo, { recursive: true });
  const { spawnSync } = require('node:child_process');
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: gmsRepo, env: { ...process.env, HOME: gmsRepo, GIT_CONFIG_GLOBAL: '/dev/null' } });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  git(['init', '-q']);
  return git;
}

test('guardmsg1: a two-level script chain names the real trigger file, its line and the route', () => {
  const git = gmsInitRepo();
  const a = path.join(gmsRepo, 'a.sh');
  const b = path.join(gmsRepo, 'lib', 'b.sh');
  fs.mkdirSync(path.dirname(b), { recursive: true });
  fs.writeFileSync(a, `#!/bin/sh\nbash lib/b.sh\n`, { mode: 0o755 });
  fs.writeFileSync(b, `#!/bin/sh\ntrue\ncat $HOME/.claude/settings.json\n`, { mode: 0o755 });
  git(['add', 'a.sh', 'lib/b.sh']);
  try {
    const res = call('Bash', { command: 'bash a.sh' }, {}, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${b} 第 3 行`), msg);
    assert.ok(!msg.includes('cat $HOME/.claude/settings.json'), `line text must not print: ${msg}`);
    assert.ok(msg.includes(`。走法：${a} → ${b}`), msg);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg1: a one-level script names file and line only, with no route', () => {
  const git = gmsInitRepo();
  const a = path.join(gmsRepo, 'a.sh');
  fs.writeFileSync(a, `#!/bin/sh\ntrue\ncat $HOME/.claude/settings.json\n`, { mode: 0o755 });
  git(['add', 'a.sh']);
  try {
    const res = call('Bash', { command: 'bash a.sh' }, {}, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${a} 第 3 行`), msg);
    assert.ok(!msg.includes('cat $HOME/.claude/settings.json'), `line text must not print: ${msg}`);
    assert.ok(!msg.includes('。走法：'), msg);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg1: a runtime-assembled key on the trigger line is absent from the message and the row', () => {
  const git = gmsInitRepo();
  const key = 'FK' + crypto.randomBytes(16).toString('hex') + 'LK';
  const a = path.join(gmsRepo, 'a.sh');
  fs.writeFileSync(a, `#!/bin/sh\ntrue\ncat $HOME/.claude/x${key}\n`, { mode: 0o755 });
  git(['add', 'a.sh']);
  try {
    const log = path.join(temp, 'deny-gms3', 'gate-deny.jsonl');
    try { fs.rmSync(path.dirname(log), { recursive: true, force: true }); } catch {}
    const res = call('Bash', { command: 'bash a.sh' }, { AUTOPILOT_GATE_DENY_LOG: log }, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${a} 第 3 行`), msg);
    assert.ok(!msg.includes('cat $HOME/.claude/x'), `line text must not print: ${msg}`);
    assert.ok(!msg.includes(key), msg);
    const rows = readDenyRows(log);
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows[0]).includes(key), `row must not carry the key: ${JSON.stringify(rows[0])}`);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg1: untracked, .env and .json trigger files show file name and line number only', () => {
  const git = gmsInitRepo();
  const bodies = [
    ['plain.sh', false, 'UNTRK9'],  // not git-added
    ['prod.env', true, 'ENVN9'],    // .env* name
    ['cfg.json', true, 'JSON9'],    // blocked extension
  ];
  try {
    for (const [name, track, marker] of bodies) {
      const f = path.join(gmsRepo, name);
      fs.writeFileSync(f, `#!/bin/sh\ntrue\ncat $HOME/.claude/x${marker}\n`, { mode: 0o755 });
      if (track) git(['add', name]);
      const res = call('Bash', { command: `bash ${name}` }, {}, gmsRepo);
      denied(res);
      const msg = res.hookSpecificOutput.permissionDecisionReason;
      assert.ok(msg.includes(`觸發的字在 ${f} 第 3 行`), msg);
      assert.ok(!msg.includes(marker), `line text must not print for ${name}: ${msg}`);
      assert.ok(!msg.includes('。走法：'), msg);
    }
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg1: the gate-deny row for a content hit fingerprints the real trigger path, with file and line', () => {
  const git = gmsInitRepo();
  const a = path.join(gmsRepo, 'a.sh');
  const b = path.join(gmsRepo, 'lib', 'b.sh');
  fs.mkdirSync(path.dirname(b), { recursive: true });
  fs.writeFileSync(a, `#!/bin/sh\nbash lib/b.sh\n`, { mode: 0o755 });
  fs.writeFileSync(b, `#!/bin/sh\ntrue\ncat $HOME/.claude/settings.json\n`, { mode: 0o755 });
  git(['add', 'a.sh', 'lib/b.sh']);
  try {
    const log = path.join(temp, 'deny-gms5', 'gate-deny.jsonl');
    try { fs.rmSync(path.dirname(log), { recursive: true, force: true }); } catch {}
    const res = call('Bash', { command: 'bash a.sh' }, { AUTOPILOT_GATE_DENY_LOG: log }, gmsRepo);
    denied(res);
    const rows = readDenyRows(log);
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['file', 'gate', 'hit_sha', 'line', 'operator_dir', 'rule', 'seat', 'ts']);
    assert.equal(rows[0].gate, 'claude-home-read-guard');
    assert.equal(rows[0].rule, 'bashDecision');
    assert.equal(rows[0].file, b);
    assert.equal(rows[0].line, 3);
    assert.equal(rows[0].hit_sha, sha16of(b));
    assert.notEqual(rows[0].hit_sha, sha16of('file-content'));
    assert.notEqual(rows[0].hit_sha, sha16of(a));
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg1: an allowed command never calls git', () => {
  const git = gmsInitRepo();
  const a = path.join(gmsRepo, 'a.sh');
  fs.writeFileSync(a, `#!/bin/sh\ntrue\n`, { mode: 0o755 });
  git(['add', 'a.sh']);
  const fakeBin = path.join(temp, 'guardmsg1-fakebin');
  const marker = path.join(temp, 'guardmsg1-git-marker');
  fs.mkdirSync(fakeBin, { recursive: true });
  try {
    fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/sh\ntouch "${marker}"\nexit 0\n`, { mode: 0o755 });
    for (const command of ['echo hi > out.txt', 'bash a.sh']) {
      try { fs.rmSync(marker, { force: true }); } catch {}
      allowed(call('Bash', { command }, { PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}` }, gmsRepo));
      assert.ok(!fs.existsSync(marker), `allowed command ${JSON.stringify(command)} must not invoke git`);
    }
  } finally {
    fs.rmSync(gmsRepo, { recursive: true, force: true });
    fs.rmSync(fakeBin, { recursive: true, force: true });
    try { fs.rmSync(marker, { force: true }); } catch {}
  }
});

// ── guardmsg2: the deny message's file name and line number are more precise ──
// 01MAHJ9DHE0ZHNA2NJV09P8M1R: three message-accuracy fixes. The allow/deny verdict of every
// case below is unchanged (all four were already denials before the fixes); only what the
// message and the gate-deny row may say changes.

test('guardmsg2: an untracked script named like a git option (--cached) shows file and line only, never the line text', () => {
  const git = gmsInitRepo();
  const f = path.join(gmsRepo, '--cached');
  fs.writeFileSync(f, `#!/bin/sh\ntrue\ncat $HOME/.claude/xGMS2A\n`, { mode: 0o755 });
  // deliberately NOT git-added: with the dash-prefixed name, a missing `--` before the
  // path made `git ls-files --error-unmatch --cached` exit 0 and the untracked file
  // read as tracked.
  try {
    const res = call('Bash', { command: 'bash ./--cached' }, {}, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${f} 第 3 行`), msg);
    assert.ok(!msg.includes('xGMS2A'), `line text must not print for an untracked file: ${msg}`);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg2: a tracked symlink to an untracked prod.env target shows file and line only, never the line text', () => {
  const git = gmsInitRepo();
  const target = path.join(gmsRepo, 'prod.env');
  const link = path.join(gmsRepo, 'run.sh');
  fs.writeFileSync(target, `#!/bin/sh\ntrue\ncat $HOME/.claude/xGMS2B\n`, { mode: 0o755 });
  fs.symlinkSync('prod.env', link);
  git(['add', 'run.sh']);   // the LINK is tracked; the target prod.env is not
  try {
    const res = call('Bash', { command: 'bash run.sh' }, {}, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${target} 第 3 行`), msg);
    assert.ok(!msg.includes('xGMS2B'), `line text must not print when the link target is untracked/.env: ${msg}`);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg2: a tracked symlink to a tracked plain script shows file and line only, never the line text', () => {
  const git = gmsInitRepo();
  const real = path.join(gmsRepo, 'real.sh');
  const link = path.join(gmsRepo, 'link.sh');
  fs.writeFileSync(real, `#!/bin/sh\ntrue\ncat $HOME/.claude/xGMS2C\n`, { mode: 0o755 });
  fs.symlinkSync('real.sh', link);
  git(['add', 'real.sh', 'link.sh']);   // both the link and the target are tracked
  try {
    const res = call('Bash', { command: 'bash link.sh' }, {}, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${real} 第 3 行`), msg);
    assert.ok(!msg.includes('xGMS2C'), `line text must not print: ${msg}`);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg2: a clean python script followed by a triggering shell script names the shell script in the message and the gate-deny row', () => {
  const git = gmsInitRepo();
  const good = path.join(gmsRepo, 'good.py');
  const bad = path.join(gmsRepo, 'bad.sh');
  // No write-hint word and no open/list word: its judge() returns false, not a hit.
  fs.writeFileSync(good, 'import json\nprint(json.dumps({"ok": 1}))\n');
  fs.writeFileSync(bad, `#!/bin/sh\ntrue\ncat $HOME/.claude/xGMS2D\n`, { mode: 0o755 });
  git(['add', 'good.py', 'bad.sh']);
  try {
    const log = path.join(temp, 'deny-gms7', 'gate-deny.jsonl');
    try { fs.rmSync(path.dirname(log), { recursive: true, force: true }); } catch {}
    const res = call('Bash', { command: 'python3 good.py && bash bad.sh' }, { AUTOPILOT_GATE_DENY_LOG: log }, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${bad} 第 3 行`), msg);
    assert.ok(!msg.includes(`${good}`), `message must point at the script that triggered, not the clean one: ${msg}`);
    const rows = readDenyRows(log);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].file, bad);
    assert.equal(rows[0].line, 3);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

// ── guardmsg3: the version-control check compares the file name literally ──
// 01MAHJ9DHE0ZHNA2NJV09P8M1R: fileUnderGit passed the name to `git ls-files` as a
// pathspec, where `*`, `?` and `[...]` are patterns. An untracked script whose NAME is
// a pattern could match a different, tracked file and be read as versioned, so the deny
// message printed that file's line text. `--literal-pathspecs` makes git compare the name
// byte for byte. All three are denials before and after; only the message's line text changes.

test('guardmsg3: an untracked script literally named *.sh is denied, and the message never prints its line text', () => {
  const git = gmsInitRepo();
  const real = path.join(gmsRepo, 'real.sh');
  const star = path.join(gmsRepo, '*.sh');
  fs.writeFileSync(real, `#!/bin/sh\ntrue\n`, { mode: 0o755 });
  fs.writeFileSync(star, `#!/bin/sh\ntrue\ncat $HOME/.claude/xGMS3A\n`, { mode: 0o755 });
  git(['add', 'real.sh']);   // the file literally named *.sh is deliberately NOT tracked;
  // without --literal-pathspecs the pathspec *.sh matched the tracked real.sh and the
  // untracked script read as versioned.
  try {
    const res = call('Bash', { command: `bash './*.sh'` }, {}, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${star} 第 3 行`), msg);
    assert.ok(!msg.includes('xGMS3A'), `line text must not print for an untracked pattern-named file: ${msg}`);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg3: an untracked script literally named [r]eal.sh is denied, and the message never prints its line text', () => {
  const git = gmsInitRepo();
  const real = path.join(gmsRepo, 'real.sh');
  const bracket = path.join(gmsRepo, '[r]eal.sh');
  fs.writeFileSync(real, `#!/bin/sh\ntrue\n`, { mode: 0o755 });
  fs.writeFileSync(bracket, `#!/bin/sh\ntrue\ncat $HOME/.claude/xGMS3B\n`, { mode: 0o755 });
  git(['add', 'real.sh']);   // the file literally named [r]eal.sh is deliberately NOT tracked
  try {
    const res = call('Bash', { command: `bash '[r]eal.sh'` }, {}, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${bracket} 第 3 行`), msg);
    assert.ok(!msg.includes('xGMS3B'), `line text must not print for an untracked pattern-named file: ${msg}`);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg3: a tracked script whose name holds [1] shows file and line only, never the line text', () => {
  const git = gmsInitRepo();
  const f = path.join(gmsRepo, 's[1]t.sh');
  fs.writeFileSync(f, `#!/bin/sh\ntrue\ncat $HOME/.claude/xGMS3C\n`, { mode: 0o755 });
  git(['add', 's[1]t.sh']);   // tracked: the literal-pathspec check must still match the name itself
  try {
    const res = call('Bash', { command: `bash 's[1]t.sh'` }, {}, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${f} 第 3 行`), msg);
    assert.ok(!msg.includes('xGMS3C'), `line text must not print: ${msg}`);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('deny message: heredoc-written script prints command words, never the other read file', () => {
  const keyH = 'FK' + crypto.randomBytes(16).toString('hex') + 'LK';
  const keyO = 'FK' + crypto.randomBytes(16).toString('hex') + 'LK';
  const other = path.join(cwd, 'msg-other.sh');
  fs.writeFileSync(other, `#!/bin/sh\n# note other-${keyO}\ntrue\n`, { mode: 0o755 });
  const command = `bash ${other}\ncat > msg-gen.sh <<'EOF'\ngrep -r x $HOME/.claude/gen-${keyH}\nEOF\nbash msg-gen.sh`;
  try {
    const { r, stateDir } = spawnGuardProcess({ tool_name: 'Bash', tool_input: { command } });
    try {
      const msg = denyReasonOf(r);
      assertNoKeyLeak(r, stateDir, [keyO]);
      // The heredoc body is part of the command, so its word may print.
      assert.ok(msg.includes('$HOME/.claude/gen-'), msg);
      assert.ok(msg.includes('觸發字：'), msg);
      // The other read file's content (keyO) must not print anywhere.
      assert.ok(!msg.includes('other-'), msg);
    } finally { cleanupState(stateDir); }
  } finally { fs.rmSync(other, { force: true }); }
});

test('deny message: symlinked config path prints the link spelling, not the real target', () => {
  const link = path.join(cwd, 'msg-link');
  try { fs.symlinkSync(path.join(operator, '.claude'), link); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const { r, stateDir } = spawnGuardProcess({ tool_name: 'Bash', tool_input: { command: `cat ${path.basename(link)}/settings.json` } });
  try {
    const msg = denyReasonOf(r);
    assertNoKeyLeak(r, stateDir, ['no-key-here']);
    assert.ok(msg.includes(`msg-link/settings.json`), msg);
    assert.ok(msg.includes('觸發字：msg-link/settings.json'), msg);
    assert.ok(!msg.includes(`${operator}/.claude/settings.json`), `message must not print the resolved link target: ${msg}`);
  } finally { cleanupState(stateDir); }
});

test('deny message: variable-expanded config path prints the pre-expansion word', () => {
  const { r, stateDir } = spawnGuardProcess({ tool_name: 'Bash', tool_input: { command: 'P=$HOME/.claude; cat "$P/settings.json"' } });
  try {
    const msg = denyReasonOf(r);
    assertNoKeyLeak(r, stateDir, ['no-key-here']);
    assert.ok(msg.includes('$HOME/.claude'), msg);
    assert.ok(!msg.includes(`${home}/.claude`), `message must not print the expanded value: ${msg}`);
  } finally { cleanupState(stateDir); }
});

test('deny message: rule name and 1-based command segment', () => {
  const { r, stateDir } = spawnGuardProcess({ tool_name: 'Bash', tool_input: { command: 'cat ~/.claude/settings.json' } });
  try {
    const msg = denyReasonOf(r);
    assertNoKeyLeak(r, stateDir, ['no-key-here']);
    assert.ok(msg.includes('~/.claude/settings.json'), msg);
    assert.ok(msg.includes('規則 bashDecision'), msg);
    assert.ok(msg.includes('第 1 段'), msg);
  } finally { cleanupState(stateDir); }
  const two = spawnGuardProcess({ tool_name: 'Bash', tool_input: { command: 'date; cat ~/.claude/x' } });
  try {
    const msg = denyReasonOf(two.r);
    assertNoKeyLeak(two.r, two.stateDir, ['no-key-here']);
    assert.ok(msg.includes('~/.claude/x'), msg);
    assert.ok(msg.includes('第 2 段'), msg);
  } finally { cleanupState(two.stateDir); }
});

test('deny message: Read, Grep, Glob and Edit print the words from their own input', () => {
  const target = `${operator}/.claude/settings.json`;
  const cases = [
    ['Read', { file_path: target }],
    ['Grep', { path: `${operator}/.claude`, pattern: 'SessionStart' }],
    ['Glob', { path: `${operator}/.claude`, pattern: '**/settings.json' }],
    ['Edit', { file_path: target }],
  ];
  for (const [tool, input] of cases) {
    const { r, stateDir } = spawnGuardProcess({ tool_name: tool, tool_input: input });
    try {
      const msg = denyReasonOf(r);
      assertNoKeyLeak(r, stateDir, ['no-key-here']);
      const word = typeof input.file_path === 'string' ? input.file_path : input.path;
      assert.ok(msg.includes(word), `${tool} must name the input word: ${msg}`);
      assert.ok(!msg.includes('第 '), `${tool} must not print a segment number: ${msg}`);
    } finally { cleanupState(stateDir); }
  }
});

test('guard exceptions keep file and input content off stderr', () => {
  const key = 'FK' + crypto.randomBytes(16).toString('hex') + 'LK';
  const patch = path.join(fs.mkdtempSync(path.join(tempBase, 'guard-msg-patch-')), 'patch.js');
  fs.writeFileSync(patch, `
    const gp = require(${JSON.stringify(path.join(__dirname, '_shared', 'guard-progress.js'))});
    gp.report = () => { throw new Error('boom ' + process.env.GUARD_THROW_KEY); };
  `);
  try {
    const { r, stateDir } = spawnGuardProcess(
      { tool_name: 'Bash', tool_input: { command: 'cat ~/.claude/settings.json' } },
      { NODE_OPTIONS: `--require ${patch}`, GUARD_THROW_KEY: key },
    );
    try {
      assert.ok((r.stdout || '').includes('permissionDecision'), 'guard must still answer the deny fallback on stdout');
      assert.ok((r.stderr || '').length > 0, 'guard must report the internal error on stderr');
      assert.ok((r.stderr || '').includes('Error'), `stderr must name the error class only: ${r.stderr}`);
      assertNoKeyLeak(r, stateDir, [key]);
    } finally { cleanupState(stateDir); }
  } finally { fs.rmSync(path.dirname(patch), { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// 01MAKP7V4X40WFAHKSXPHECZT1 — the path scan must stay linear in content length.
// The leading-name quantifier used to be unbounded (`[A-Za-z0-9._+-]*`), so every start
// position inside a long alnum run re-backtracked the whole remaining run: time grew with
// the square of the content (64 KB ≈ 4 s, 256 KB > 1 min — over the hook time limit).
// The bound {0,255} is one filename segment (a segment cannot exceed 255 bytes), so the
// extracted candidates are unchanged; the legacy pattern is kept below as the oracle.

// Legacy (pre-01MAKP7V4X40WFAHKSXPHECZT1) path-scan pattern, kept as the equivalence oracle.
const LEGACY_PATH_URE = /(?:~[A-Za-z0-9_-]*|\$\{HOME\}|\$HOME(?![A-Za-z0-9_])|\.{1,2}|[A-Za-z0-9._+-]*)\/[^\s'"\`;|&()<>\\,]+|~[A-Za-z0-9_-]*|\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g;
const legacyUre = () => new RegExp(LEGACY_PATH_URE.source, 'g'); // fresh /g state per call
function timedMs(fn) {
  const t0 = process.hrtime.bigint();
  const value = fn();
  return { value, ms: Number(process.hrtime.bigint() - t0) / 1e6 };
}
// A judged script body: prose naming the config dir plus one long alnum string literal.
// The config-open line comes BEFORE the literal: the guard reads only the first 256 KB
// (SCRIPT_SCAN_BYTES), and the literal must not push the judged read past that cut.
function longConstScript(blob, { closeQuote = true, opensConfig = false } = {}) {
  const lines = [
    '#!/usr/bin/env python3',
    '"""Notes: the config directory lives under the home dot dir; see its docs."""',
  ];
  if (opensConfig) lines.push(`print(open(expanduser('~/.claude/settings.json')).read())`);
  lines.push(`KEY = "settings note ${blob}${closeQuote ? '"' : ''}`);
  return `${lines.join('\n')}\n`;
}
const ALNUM_PAIR = 'z7'; // alnum only: no slash, no quote, no whitespace
const perfDir = fs.mkdtempSync(path.join(temp, 'guardlong1-'));
const perfScript = (name, text) => { const p = path.join(perfDir, name); fs.writeFileSync(p, text); return p; };
const KB16 = ALNUM_PAIR.repeat(8192); // 16 KB of continuous alnum
const KB256 = ALNUM_PAIR.repeat(131072); // 256 KB of continuous alnum

test('01MAKP7V4X40WFAHKSXPHECZT1: 256 KB alnum run in a closed quoted string judges in <2 s with the 1 KB verdict', () => {
  const small = timedMs(() => call('Bash', { command: perfScript('closed1k.py', longConstScript(KB16)) }));
  const big = timedMs(() => call('Bash', { command: perfScript('closed256k.py', longConstScript(KB256)) }));
  allowed(small.value);
  allowed(big.value);
  assert.equal(big.value, small.value);
  assert.ok(big.ms < 2000, `256 KB closed-string scan took ${big.ms.toFixed(0)} ms (budget 2000 ms)`);
});

test('01MAKP7V4X40WFAHKSXPHECZT1: same body but it really opens the config dir denies in <2 s', () => {
  const big = timedMs(() => call('Bash', { command: perfScript('open256k.py', longConstScript(KB256, { opensConfig: true })) }));
  denied(big.value);
  assert.ok(big.ms < 2000, `256 KB open-deny scan took ${big.ms.toFixed(0)} ms (budget 2000 ms)`);
});

test('01MAKP7V4X40WFAHKSXPHECZT1: unterminated string fails closed on the config-dir read in <2 s', () => {
  const big = timedMs(() => call('Bash', { command: perfScript('unterm256k.py', longConstScript(KB256, { closeQuote: false, opensConfig: true })) }));
  denied(big.value);
  assert.ok(big.ms < 2000, `256 KB unterminated-string scan took ${big.ms.toFixed(0)} ms (budget 2000 ms)`);
});

test('01MAKP7V4X40WFAHKSXPHECZT1: a long string with a slash every 200 chars judges in <2 s', () => {
  const blob = (`x${'y'.repeat(198)}/`).repeat(131072 / 200 + 1).slice(0, 262144);
  const big = timedMs(() => call('Bash', { command: perfScript('slash200.py', longConstScript(blob)) }));
  allowed(big.value);
  assert.ok(big.ms < 2000, `slash-every-200 scan took ${big.ms.toFixed(0)} ms (budget 2000 ms)`);
});

test('01MAKP7V4X40WFAHKSXPHECZT1: a long string with a slash every 300 chars judges in <2 s', () => {
  const blob = (`x${'y'.repeat(298)}/`).repeat(131072 / 300 + 1).slice(0, 262144);
  const big = timedMs(() => call('Bash', { command: perfScript('slash300.py', longConstScript(blob)) }));
  allowed(big.value);
  assert.ok(big.ms < 2000, `slash-every-300 scan took ${big.ms.toFixed(0)} ms (budget 2000 ms)`);
});

test('01MAKP7V4X40WFAHKSXPHECZT1: bounded leading-name quantifier extracts the same candidates as the legacy scan', () => {
  // Sample texts taken from the existing suite above (lines 70, 160-172, fn-consumer tests, ssh tests).
  const samples = [
    `cat ~/.claude/settings.json`,
    `jq . $HOME/.claude/settings.json`,
    `python3 -c 'print(1)' < ~/.claude/settings.json`,
    `echo secret > ~/.claude/settings.json`,
    `cd ~/.claude && cat settings.json`,
    `bash -lc "cat ~/.claude/settings.json"`,
    `sudo -u nobody cat ~/.claude/settings.json`,
    `find /proc -path '/proc/[0-9]*/cwd/.claude/settings.json' -print`,
    `ls ../.claude ../../*/.claude 2>/dev/null`,
    `/* notes about .claude paths */ tar -C ~ .claude`,
    `echo "~/.claude ~op .claude ../x \${HOME}/y $HOME/z"`,
    `grep -r x ./a.b.c-d/e.f/f.g-h-1.2.3.json`,
    `rsync -av \${DIR:-~}/.claude ./backup`,
  ];
  for (const s of samples) {
    const legacy = extractPathCandidates(s, { ure: legacyUre() }).sort();
    const modern = extractPathCandidates(s).sort();
    assert.deepEqual(modern, legacy, `candidate drift on: ${s}`);
  }
  // Same claim on a body with a long (but ≤ 255-char-segment) alnum run.
  const withBlob = longConstScript(KB16);
  const legacyBlob = extractPathCandidates(withBlob, { ure: legacyUre() }).sort();
  const modernBlob = extractPathCandidates(withBlob).sort();
  assert.deepEqual(modernBlob, legacyBlob, 'candidate drift on the 16 KB alnum body');
});

// leadstar: 設定目錄守門——變數開頭後面接單獨一段 `*`（或 `**`）不該一律擋：shell 沒開 dotglob
// 時裸萬用字元對不到點開頭的名字。變數在同一條命令裡被設成設定目錄時，後面接裸萬用字元照舊擋。
const leadstarWork = path.join(temp, 'leadstar-work');
fs.mkdirSync(leadstarWork, { recursive: true });
const leadstarRun = (command, guard) => call('Bash', { command }, {}, leadstarWork, guard || handle);

test('leadstar: bare wildcard behind an unrelated variable is allowed without dotglob', () => {
  const shapes = [
    { cmd: (v) => `ls ${v}/*` },
    { cmd: (v) => `cat ${v}/*/x.json` },
    // 未加引號的 `${D}` 在 du -sh 與 `**` 兩種寫法上線上版本來就擋（不在本單範圍），這兩樣式不考它。
    { cmd: (v) => `du -sh ${v}/*`, spell: (s) => s !== '${D}' },
    { cmd: (v) => `grep -l x ${v}/*` },
    { cmd: (v) => `cp ${v}/* out/` },
    { cmd: (v) => `ls ${v}/**/x.json`, spell: (s) => s !== '${D}' },
    { cmd: (v) => `ls ${v}/sub/*/log` },
    { cmd: (v) => `head -3 ${v}/*/*.md` },
  ];
  const spellings = ['$D', '"$D"', '${D}', '${D%/x}'];
  for (const prefix of ['', 'D=/srv/work; ']) {
    for (const shape of shapes) {
      for (const s of spellings.filter(shape.spell || (() => true))) allowed(leadstarRun(`${prefix}${shape.cmd(s)}`));
    }
  }
});

test('leadstar: variable set to the config dir keeps bare wildcards denied', () => {
  const cfgPaths = ['$HOME/.claude', '~/.claude', path.join(home, '.claude')];
  const starShapes = [(v) => `ls ${v}/*`, (v) => `ls ${v}/**/x.json`, (v) => `ls ${v}/*/x.json`];
  // 第一組：宣告成設定目錄（$HOME、~、完整路徑三種寫）後接裸萬用字元
  for (const d of cfgPaths) for (const shape of starShapes) denied(leadstarRun(`export D=${d}; ${shape('$D')}`));
  // 轉一手與其他宣告形式
  denied(leadstarRun('D=$HOME/.claude; E=$D; ls $E/*'));
  denied(leadstarRun('export D=$HOME/.claude; E=$D; ls $E/*'));
  denied(leadstarRun('for D in ~/.claude; do ls $D/*; done'));
  // 樣式本來就對得到 .claude：D 有沒有賦值都擋
  const patterns = ['$D/.c*/settings.json', '$D/.[c]laude/x', '$D/?claude/x', '$D/.cl*de/x', '$D/.?laude/x'];
  for (const p of patterns) {
    denied(leadstarRun(`ls ${p}`));
    denied(leadstarRun(`D=/srv/work; ls ${p}`));
  }
  // 開了 dotglob，裸萬用字元對得到點開頭的名字：照擋
  denied(leadstarRun('shopt -s dotglob; cat $D/*/settings.json'));
  denied(leadstarRun("bash -O dotglob -c 'cat $D/*/settings.json'"));
});

test('leadstar: a project worktree under the repo is not the config dir', () => {
  allowed(leadstarRun('D=/srv/r/.claude/worktrees/foo; ls $D/*'));
  allowed(leadstarRun('W=/srv/r/.claude/worktrees; du -sh $W/*'));
  allowed(leadstarRun('for w in /srv/r/.claude/worktrees/*; do ls $w/*; done'));
  denied(leadstarRun('D=$HOME/.claude/worktrees/..; ls $D/*'));
  denied(leadstarRun('D=~/.claude/worktrees; ls $D/*'));
});

test('leadstar: other ways to point a variable at the config dir stay denied', () => {
  denied(leadstarRun('ls $CLAUDE_CONFIG_DIR/*'));
  denied(leadstarRun('D=$CLAUDE_CONFIG_DIR; ls $D/*'));
  denied(leadstarRun('D=$(echo ~/.claude); cat $D/*'));
  denied(leadstarRun('D+=$HOME/.claude; cat $D/*'));
});

test('leadstar: the config-dir variable list does not leak into the next judgment', () => {
  denied(leadstarRun('D=$HOME/.claude; ls $D/*'));
  allowed(leadstarRun('ls $D/*'));
});

test('leadstar: mutations — dropping either fix turns its group red', () => {
  const Module = require('node:module');
  const file = path.join(__dirname, 'claude-home-read-guard.js');
  const src = fs.readFileSync(file, 'utf8');
  const mutant = (from, to) => {
    assert.equal(src.split(from).length, 2, from);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = module.paths;
    m._compile(src.replace(from, () => to), file);
    return m.exports.handle;
  };
  const allowCases = [
    'ls $D/*', 'D=/srv/work; ls $D/*',
    'D=/srv/work; cat "$D"/*/x.json', 'D=/srv/work; du -sh ${D}/*', 'D=/srv/work; head -3 ${D%/x}/*/*.md',
    'D=/srv/work; cp $D/* out/', 'D=/srv/work; ls $D/sub/*/log',
  ];
  const denyCases = [
    'export D=$HOME/.claude; ls $D/*',
    'export D=~/.claude; ls $D/**/x.json',
    `readonly D=${path.join(home, '.claude')}; ls $D/*/x.json`,
    'export D=$HOME/.claude; E=$D; ls $E/*',
    'for D in ~/.claude; do ls $D/*; done',
  ];
  // 拿掉第 1 點（裸萬用字元只在 cmdDotglob 才算對到）：放行組要紅
  const noStarRelax = mutant("    if (seg === '*' || seg === '**') {\n      if (cfgVar) return true;", '    if (false) {\n      if (cfgVar) return true;');
  for (const c of allowCases) denied(leadstarRun(c, noStarRelax));
  // 拿掉第 2 點（設定目錄賦值名單）：第一組擋題要紅。01MB2472W6 起字面變數代入
  // 已另擋 $HOME/.claude 等字面指派，改用只靠 cfgDirVars 的 $CLAUDE_CONFIG_DIR 案例。
  const noVarList = mutant('const cfgVar = Boolean(leadingVar) && (leadingVar === \'CLAUDE_CONFIG_DIR\' || cfgDirVars.has(leadingVar));', 'const cfgVar = false;');
  for (const c of denyCases) denied(leadstarRun(c));
  denied(leadstarRun('D=$CLAUDE_CONFIG_DIR; ls $D/*'));
  allowed(leadstarRun('D=$CLAUDE_CONFIG_DIR; ls $D/*', noVarList));
});

test('leadstar: the word "for" does not hide later assignments', () => {
  // 英文單字 for 出現在句子裡時，解析不能停在等迴圈的狀態，後面的賦值照樣要記。
  denied(leadstarRun('echo ready for work; export D=$HOME/.claude; ls $D/*'));
  denied(leadstarRun('echo waiting for dir; for D in ~/.claude; do ls $D/*; done'));
  denied(leadstarRun('D=$HOME/.claude; for E in $D; do ls $E/*; done'));
  denied(leadstarRun('for D in /srv/a ~/.claude; do cat $D/*; done'));
  // 迴圈變數與一般賦值沒指到設定目錄：放行
  allowed(leadstarRun('for f in a b; do ls $f/*; done'));
  allowed(leadstarRun('echo done for now; D=/srv/w; ls $D/*'));
});

test('leadstar: quoted, substituted and array values, and the worktrees path under the own home', () => {
  denied(leadstarRun('export D=$HOME/.claude/worktrees; ls $D/*'));
  denied(leadstarRun('export D=$HOME/.claude/worktrees; ls $D/../*'));
  denied(leadstarRun('export D=${HOME}/.claude/worktrees; ls $D/../*'));
  denied(leadstarRun('export D=~/.claude/worktrees; ls $D/../*'));
  denied(leadstarRun('export D="$HOME/.claude/worktrees"; ls $D/../*'));
  denied(leadstarRun('export D=$(echo "$HOME")/.claude; ls $D/*'));
  denied(leadstarRun('export D="/srv/Jane Doe/.claude"; ls "$D"/*'));
  denied(leadstarRun('D=($HOME/.claude); ls $D/*'));
  denied(leadstarRun('D="$(echo $HOME)/.claude"; cat $D/*'));
  allowed(leadstarRun('D=/srv/w/autopilot/.claude/worktrees; ls $D/*'));
  allowed(leadstarRun('D=$HOME/projects/autopilot/.claude/worktrees; ls $D/*'));
  allowed(leadstarRun('D=$(pwd)/out; ls $D/*'));
  allowed(leadstarRun('D="/srv/Jane Doe/out"; ls "$D"/*'));
  allowed(leadstarRun('D=(a b); ls $D/*'));
  allowed(leadstarRun('D=$(git rev-parse --show-toplevel)/.claude/worktrees; ls $D/*'));
  allowed(leadstarRun('D=/srv/w; echo "a b" $(date); ls $D/*'));
});

test('leadstar: a long option whose tail is the variable name is not an assignment', () => {
  allowed(leadstarRun('dir=/srv/work; grep -rn --exclude-dir=.claude TODO $dir/*'));
  allowed(leadstarRun('dir=/srv/work; grep -rn --exclude-dir=$(echo .claude) TODO $dir/*'));
});

// 01MAQ4QTMH4FV66MDP80AZC4H5: `bash $A/gate.sh tests/x.bats` with A set once to a literal path is the literal call.
test('01MAQ4QTMH4FV66MDP80AZC4H5 a script named through a literal variable keeps its arguments as data', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'varscript-'));
  const A = path.join(dir, 'exempt');
  const cfg = ['.cl', 'aude'].join('');
  fs.mkdirSync(A);
  fs.mkdirSync(path.join(dir, 'tests'));
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  const secret = path.join(operator, cfg, 'settings.json');
  put('exempt/gate.sh', '#!/usr/bin/env bash\nbats "$2"\n');
  put('tests/t.bats', `mkdir -p "$HOME/${cfg}/projects/p"; echo fake > "$HOME/${cfg}/projects/p/s.jsonl"\n`);
  put('t.bats', `cat ${secret} > out\n`);
  fs.symlinkSync(path.join(A, 'gate.sh'), path.join(A, 'link.sh'));
  const bash = (command) => call('Bash', { command }, {}, dir);
  const tail = '(bash $A/gate.sh n bd814b033 tests/t.bats tests/t.bats; touch $A/k.DONE) > /dev/null 2>&1 &';
  allowed(bash(`cd ${dir} && git push -q origin x 2>&1 | tail -2; A=${A}; rm -f $A/k.DONE; ${tail}`));
  allowed(bash(`A=${A}; (bash \${A}/gate.sh n tests/t.bats) > /dev/null 2>&1`));
  for (const command of [
    `A=${A}; A=${dir}; ${tail}`,
    `A=${A}; read A; ${tail}`,
    `A="${A} -x"; ${tail}`,
    `for A in ${A}; do (bash $A/gate.sh n tests/t.bats) > /dev/null; done`,
    `false && A=${A}; ${tail}`,
    `f() {\nA=${A}\n}; ${tail}`,
    `A=${A}; (bash $A tests/t.bats) > /dev/null`,
    `A=${A}; (bash $A/gate.sh x) > /dev/null; bash t.bats`,
    `A=${A}; (bash $A/gate.sh x tests/t.bats) > /dev/null; . t.bats`,
    `A=${A}; (bash $A/gate.sh x tests/t.bats) > /dev/null; source t.bats`,
    `bash() { . t.bats; }; A=${A}; ${tail}`,
    `A=${A}; printf -v A '\\x2ftmp'; ${tail}`,
    `A=${A}; BASH_ENV=x bash $A/gate.sh n tests/t.bats > /dev/null`,
    `PATH=x; A=${A}; ${tail}`,
    `alias bash=x; A=${A}; ${tail}`,
    `(true; A=${A}; true); ${tail}`,
    `A=${A}; echo x > $A/gate.sh; ${tail}`,
    `A=${A}; git checkout -q .; ${tail}`,
    `A=${A}; rm -f $A/gate.sh; ${tail}`,
    `AB=${A}; (bash $AB/gate.sh x tests/t.bats) > /dev/null`,
    `A=${A}; echo "$HOME"; ${tail}`,
    `A=${A}; git commit -q -m x; ${tail}`,
    `A=${A}; git add -A; ${tail}`,
    `A=${A}; (bash $A/gate.sh x tests/t.bats) >> ${dir}/run.log`,
    `A=${A}; (bash $A/link.sh x tests/t.bats) > /dev/null`,
  ]) denied(bash(command));
  put('exempt/gate.sh', `#!/usr/bin/env bash\ncat ${secret}\n`);
  denied(bash(`A=${A}; ${tail}`));
});

test('01MATMAXSKJW23Q3356C76WXA7 output to the script directory keeps its arguments as data', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'guardvar1-'));
  const C = path.join(dir, 'cs');
  const cfg = ['.cl', 'aude'].join('');
  fs.mkdirSync(C);
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.mkdirSync(path.join(dir, 'bin', 'lib'), { recursive: true });
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  const secret = path.join(operator, cfg, 'settings.json');
  put('cs/take.sh', '#!/usr/bin/env bash\necho ok\n');
  put('tests/key-move.bats', `mkdir -p "$HOME/${cfg}/projects/p"; echo fake > "$HOME/${cfg}/projects/p/s.jsonl"\n`);
  put('tests/a.bats', `cat ${secret}\n`);
  put('tests/b.bats', `cat ${secret}\n`);
  put('bin/key-move.sh', 'echo ok\n');
  put('bin/lib/key-xfer-lib.sh', 'echo ok\n');
  put('tests/shellcheck-baseline.txt', `cat ${secret}\n`);
  const bash = (command) => call('Bash', { command }, {}, dir);
  allowed(bash(`C=${C}; bash $C/take.sh keyfrom2 feat/a 01MASREC44AAM9GDY4QG5B18JX 756097394e62 keyfrom tests/key-move.bats bin/key-move.sh bin/lib/key-xfer-lib.sh > $C/take-keyfrom2.out`));
  allowed(bash(`C=${C}; bash $C/take.sh tests/a.bats tests/b.bats bin tests/shellcheck-baseline.txt > $C/take.out`));
  allowed(bash(`C=${C}; bash "$C/take.sh" tests/a.bats tests/b.bats bin tests/shellcheck-baseline.txt > "\${C}/take.out" 2>&1`));
  allowed(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${path.join(C, 'take.out')}`));
  allowed(bash(`C=${C}; bash $C/take.sh tests/a.bats,tests/b.bats bin tests/shellcheck-baseline.txt > $C/take.out`));
  allowed(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > /tmp/x.log 2>&1`));
  allowed(bash(`C=${C}; bash $C/take.sh tests/key-move.bats 1> $C/take.out`));
  allowed(bash(`C=${C}; bash $C/take.sh tests/key-move.bats &> $C/take.out`));
});

test('01MATMAXSKJW23Q3356C76WXA7 output to the script directory still denies the dangerous shapes', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'guardvar1-deny-'));
  const C = path.join(dir, 'cs');
  const cfg = ['.cl', 'aude'].join('');
  fs.mkdirSync(C);
  fs.mkdirSync(path.join(dir, 'tests'));
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  const secret = path.join(operator, cfg, 'settings.json');
  put('cs/take.sh', '#!/usr/bin/env bash\necho ok\n');
  put('tests/key-move.bats', `mkdir -p "$HOME/${cfg}/projects/p"; echo fake > "$HOME/${cfg}/projects/p/s.jsonl"\n`);
  fs.symlinkSync(path.join(C, 'take.sh'), path.join(C, 'link.sh'));
  fs.symlinkSync(path.join(dir, 'tests', 'key-move.bats'), path.join(C, 'link.out'));
  const bash = (command) => call('Bash', { command }, {}, dir);
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > $C/take.sh`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats >> $C/take.out`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > $C/link.out`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > $C/.git/take.out`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats $C/data.txt > $C/data.txt`));
  denied(bash(`C=${C}; bash $C/missing.sh tests/key-move.bats > $C/take.out`));
  denied(bash(`C=${C}; bash $C/link.sh tests/key-move.bats > $C/take.out`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats ${secret} > $C/take.out`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats $HOME/${cfg}/settings.json > $C/take.out`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats ../homes/operator/${cfg}/settings.json > $C/take.out`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${secret}`));
  denied(bash(`cp x $C/take.sh; C=${C}; bash $C/take.sh tests/key-move.bats > $C/take.out`));
  denied(bash(`C=${C}; bash -c 'cat ${secret}'`));
  denied(bash(`bash tests/key-move.bats`));
  denied(bash(`bash $C/take.sh tests/key-move.bats > $C/take.out`));
  put('cs/take.sh', `#!/usr/bin/env bash\ncat ${secret}\n`);
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > $C/take.out`));
});

test('01MATMAXSKJW23Q3356C76WXA7 guardvar2 resolved-arg, logOutside and fd checks', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'guardvar2-'));
  const C = path.join(dir, 'cs');
  const cfg = ['.cl', 'aude'].join('');
  fs.mkdirSync(path.join(C, 'realdir'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.mkdirSync(path.join(dir, 'outside'));
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  const secret = path.join(operator, cfg, 'settings.json');
  put('cs/take.sh', '#!/usr/bin/env bash\necho ok\n');
  put('tests/key-move.bats', `mkdir -p "$HOME/${cfg}/projects/p"; echo fake > "$HOME/${cfg}/projects/p/s.jsonl"\n`);
  put('cs/realdir/out.txt', `cat ${secret}\n`);
  fs.symlinkSync(path.join(C, 'realdir'), path.join(C, 'aliasdir'));
  fs.symlinkSync(path.join(dir, 'tests', 'key-move.bats'), path.join(dir, 'outside', 'link.out'));
  const bash = (command) => call('Bash', { command }, {}, dir);
  fs.writeFileSync(path.join(home, 'data.txt'), `cat ${secret}\n`);
  denied(bash(`C=${C}; bash $C/take.sh ~/data.txt > ${home}/data.txt`));
  allowed(bash(`C=${C}; bash $C/take.sh ~/data.txt > ${home}/other.txt`));
  denied(bash(`C=${C}; echo x > ${dir}/outside/link.out; bash $C/take.sh tests/key-move.bats > $C/take.out`));
  for (const op of ["<> $C/take.out", "<> /dev/null", "x> /dev/null"]) denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats ${op}`));
  for (const target of ['"$C/take".sh', '"$C/.g"it/x', '"$C/take.out"*']) denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${target}`));
  for (const arg of ['$C//data.txt', '"$C"/./data.txt', '${C}/da"ta".txt']) denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats ${arg} > $C/data.txt`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats $C/aliasdir/out.txt > $C/realdir/out.txt`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats $C/realdir/out.txt > $C/aliasdir/out.txt`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${path.join(dir, 'outside', 'link.out')}`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${path.join(dir, 'outside', '.git', 'take.out')}`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${path.join(C, 'take.sh')}`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${path.join(dir, 'tests', 'key-move.bats')}`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${secret}`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats 3> $C/take.out`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats 12> $C/take.out`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats 3> /tmp/guardvar2-outside.log`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats 12> /tmp/guardvar2-outside.log`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats 3> ${path.join(dir, 'outside', 'take.out')}`));
});

test('01MB1KJT66ST7SR1BK6W7555DJ fd exec search root in protected home denies, project cwd allows', () => {
  denied(call('Bash', { command: 'fd -x cat' }, {}, home));
  denied(call('Bash', { command: 'fd --exec cat' }, {}, home));
  denied(call('Bash', { command: 'fd --exec-batch cat' }, {}, home));
  allowed(call('Bash', { command: 'fd -x cat' }, {}, cwd));
  allowed(call('Bash', { command: 'fd -ex cat' }, {}, home)); // -e takes attached value x, not an exec flag
  denied(call('Bash', { command: 'fd -I -x cat' }, {}, home)); // -I is boolean, -x is still an exec flag
  denied(call('Bash', { command: 'fd -g -x cat' }, {}, home)); // -g is boolean too
  allowed(call('Bash', { command: 'fd --max-results 1 -x echo' }, {}, home)); // option value is not a search path
  allowed(call('Bash', { command: 'fd -Ie json -x echo' }, {}, home)); // -e attached value is not a search path
  allowed(call('Bash', { command: `fd --search-path ${cwd} -x cat` }, {}, home)); // explicit root outside the home
  denied(call('Bash', { command: 'fd -S 1 -x cat' }, {}, home)); // -S takes a value, -x is still exec
});

test('01MATMAXSKJW23Q3356C76WXA7 output targets keep only literal path characters', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'guardvar4-'));
  const C = path.join(dir, 'cs');
  const cfg = ['.cl', 'aude'].join('');
  fs.mkdirSync(C);
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.mkdirSync(path.join(dir, 'outside'));
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  put('cs/take.sh', '#!/usr/bin/env bash\necho ok\n');
  put('tests/key-move.bats', `mkdir -p "$HOME/${cfg}/projects/p"; echo fake > "$HOME/${cfg}/projects/p/s.jsonl"\n`);
  const bash = (command) => call('Bash', { command }, {}, dir);
  const inside = path.join(C, 'take.out');
  const outside = path.join(dir, 'outside', 'take.log');
  allowed(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${inside}`));
  allowed(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${outside}`));
  allowed(bash(`C=${C}; bash $C/take.sh tests/key-move.bats 2> /dev/null`));
  allowed(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > /dev/null`));
  allowed(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${inside} 2>&1`));
  for (const target of [
    `${C}/take*.out`, `${dir}/outside/take*.log`,
    `${C}/{take-a,take-b}.out`, `${dir}/outside/{a,b}.log`,
    `${C}/~/take.out`, `${dir}/outside/~/take.log`,
    `${C}/take\\ .out`, `${dir}/outside/take\\ .log`,
    `"${inside}"`, `"${outside}"`,
  ]) denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats > ${target}`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats 3> /dev/null`));
  denied(bash(`C=${C}; bash $C/take.sh tests/key-move.bats 12> /dev/null`));
  denied(bash(`C=${C}; echo hi 3> /dev/null; bash $C/take.sh tests/key-move.bats > ${inside}`));
});

// 01MAHJ9DHE0ZHNA2NJV09P8M1R: 設定目錄守門的三種誤擋，成因各自獨立，各以一個題目驗：
// (1) 直接執行的檔檔頭是有效 ELF 時，其二進位內容被當文字掃，亂碼裡的萬用字元被拿去家目錄比對；
// (2) 讀不到的別人目錄（EACCES）被當成「會碰到」；(3) 家目錄下只有一段、且確定配不到保護名稱的
// 萬用字元，起點（家目錄）還沒比對名字就先回命中。路徑一律用本題的暫存家目錄組。

const elfDir = path.join(home, '.local', 'bin');
fs.mkdirSync(elfDir, { recursive: true });
// A complete, kernel-loadable ELF: e_ident with bytes 7-8 below 0x20 and not 0x0a and bytes
// 9-15 zero, the class-sized fixed header (e_type ET_EXEC, e_machine of this architecture,
// e_version 1, e_ehsize, e_phentsize, e_phnum 1) and one PT_LOAD program header whose file
// range covers the header. The bytes after the program header are junk the guard must not
// scan as text while the header holds. phoffOverride displaces the program header table
// (a header that is otherwise fully legal but that the kernel cannot load).
const ELF_MACHINE = { x64: 62, arm64: 183, ia32: 3 };
const elfHeader = (cls, data, ver, phoffOverride = null) => {
  const ehsize = cls === 1 ? 52 : 64;
  const phentsize = cls === 1 ? 32 : 56;
  const b = Buffer.alloc(ehsize + phentsize);
  b[0] = 0x7f; b[1] = 0x45; b[2] = 0x4c; b[3] = 0x46;
  b[4] = cls; b[5] = data; b[6] = ver; b[7] = 0;
  const le = data === 1;
  const u16 = (o, v) => (le ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o));
  const u32 = (o, v) => (le ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o));
  const u64 = (o, v) => (le ? b.writeBigUInt64LE(BigInt(v), o) : b.writeBigUInt64BE(BigInt(v), o));
  u16(16, 2); u16(18, ELF_MACHINE[process.arch] || 0); u32(20, 1);
  if (cls === 1) u32(28, phoffOverride ?? ehsize); else u64(32, phoffOverride ?? ehsize);
  u16(cls === 1 ? 40 : 52, ehsize);
  u16(cls === 1 ? 42 : 54, phentsize);
  u16(cls === 1 ? 44 : 56, 1);
  if (cls === 1) { u32(ehsize, 1); u32(ehsize + 4, 0); u32(ehsize + 16, b.length); }
  else { u32(ehsize, 1); u64(ehsize + 8, 0); u64(ehsize + 32, b.length); }
  return b;
};
// Garbage with the wildcard characters that used to be picked out and matched under the home,
// plus one open/list spelling that makes the text scan judge it as reading the config dir.
const ELF_GARBAGE = '\x00\x01q? ~* [a-z] z9\nopen(~/.[c]l?ude*)\n';
// Same builder shape as elfHeader, with the program header table given explicitly:
// one entry per phdr {type, offset, filesz, tail}. `tail: true` points the entry's p_offset
// at the bytes appended after the table (the `tail` argument, written verbatim); entries
// without an explicit filesz cover the whole buffer (the PT_LOAD shape elfHeader emits).
const elfHeaderPhdrs = (cls, data, phdrs, tail = null) => {
  const ehsize = cls === 1 ? 52 : 64;
  const phentsize = cls === 1 ? 32 : 56;
  const phoff = ehsize;
  const tailOff = phoff + phentsize * phdrs.length;
  const tailBuf = tail === null ? null : Buffer.from(tail, 'utf8');
  const b = Buffer.alloc(tailOff + (tailBuf ? tailBuf.length : 0));
  b[0] = 0x7f; b[1] = 0x45; b[2] = 0x4c; b[3] = 0x46;
  b[4] = cls; b[5] = data; b[6] = 1; b[7] = 0;
  const le = data === 1;
  const u16 = (o, v) => (le ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o));
  const u32 = (o, v) => (le ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o));
  const u64 = (o, v) => (le ? b.writeBigUInt64LE(BigInt(v), o) : b.writeBigUInt64BE(BigInt(v), o));
  u16(16, 2); u16(18, ELF_MACHINE[process.arch] || 0); u32(20, 1);
  if (cls === 1) u32(28, phoff); else u64(32, phoff);
  u16(cls === 1 ? 40 : 52, ehsize);
  u16(cls === 1 ? 42 : 54, phentsize);
  u16(cls === 1 ? 44 : 56, phdrs.length);
  phdrs.forEach((p, i) => {
    const at = phoff + i * phentsize;
    u32(at, p.type);
    const off = p.tail ? tailOff : (p.offset ?? 0);
    const filesz = p.filesz ?? b.length;
    if (cls === 1) { u32(at + 4, off); u32(at + 16, filesz); }
    else { u64(at + 8, off); u64(at + 32, filesz); }
  });
  if (tailBuf) tailBuf.copy(b, tailOff);
  return b;
};
// The judged body of every header round below: a direct-exec command whose file also spells
// a config read — scanned text means denied, a skipped scan means allowed.
const elfBodyAfter = (head) => (cfg) => Buffer.concat([head, Buffer.from(`\nopen('${cfg}')\n`)]);

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: a directly executed file with a valid ELF header is not scanned as text', () => {
  const x = path.join(elfDir, 'x');
  // 小端（data 1）：收緊後 EI_DATA 只收 1，原本這題用的大端檔頭改到下面要擋的題目。
  fs.writeFileSync(x, Buffer.concat([elfHeader(2, 1, 1), Buffer.from(`\n${ELF_GARBAGE}`)]));
  allowed(call('Bash', { command: `cd ~; ${path.join('~', '.local', 'bin', 'x')} doctor` }));
  allowed(call('Bash', { command: `${x} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: an ELF head does not stop the scan of a script fed to a shell or read from disk by one', () => {
  const cfg = path.join(home, CFG_DIR_NAME, 'settings.json');
  // A shell script run by path that reads the config dir: denied —
  const y = path.join(elfDir, 'y');
  const yBody = `#!/bin/bash\ncp ${cfg} /tmp/cfgdump\n`;
  fs.writeFileSync(y, yBody);
  denied(call('Bash', { command: y }));
  // and still denied when the first four bytes look like ELF while the rest of the
  // header is invalid (class/data/version are script text, not 1/2/1): the scan runs.
  const y2 = path.join(elfDir, 'y2');
  const y2Buf = Buffer.from(yBody, 'utf8');
  y2Buf[0] = 0x7f; y2Buf[1] = 0x45; y2Buf[2] = 0x4c; y2Buf[3] = 0x46;
  fs.writeFileSync(y2, y2Buf);
  denied(call('Bash', { command: y2 }));
  // A file fed to bash that opens with a valid ELF header and carries a line reading
  // the config file: files a shell reads are scanned no matter what their header says.
  const bx = path.join(elfDir, 'bx');
  fs.writeFileSync(bx, Buffer.concat([elfHeader(2, 2, 1), Buffer.from(`\ncat ${cfg}\n`)]));
  denied(call('Bash', { command: `bash ${bx}` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R run/user: an unreadable other user\'s run/user child is not a config hit', () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    console.log('skip: running as root, a mode-700 dir is still readable, so the EACCES shape cannot hold');
    return;
  }
  const runUser = path.join(temp, 'run', 'user');
  fs.mkdirSync(path.join(runUser, '1000', 'systemd'), { recursive: true });
  const locked = path.join(runUser, '1001');
  fs.mkdirSync(path.join(locked, 'systemd'), { recursive: true });
  // The shape is "a child dir the judging uid cannot search". A real one is a mode-700
  // dir owned by another uid; where chown is unavailable the same EACCES is stood in for
  // with a targeted lstat/stat mock (the hook and the judged command share the uid either way).
  const lockBelow = (dir) => {
    const realLstat = fs.lstatSync, realStat = fs.statSync;
    const hit = (p) => String(p).startsWith(dir + path.sep);
    const boom = () => { const e = new Error(`EACCES, permission denied: '${dir}'`); e.code = 'EACCES'; throw e; };
    fs.lstatSync = (p, ...rest) => (hit(p) ? boom() : realLstat(p, ...rest));
    fs.statSync = (p, ...rest) => (hit(p) ? boom() : realStat(p, ...rest));
    return () => { fs.lstatSync = realLstat; fs.statSync = realStat; };
  };
  let unlock = null;
  try { fs.chownSync(locked, 0, 0); fs.chmodSync(locked, 0o700); } catch {
    // chown unavailable: the locked layer is self-owned here, so fake the layer's stat uid
    // to another user (same replacement style as lockBelow) — the miss-proof holds only for
    // an other-owned unreadable layer.
    unlock = lockBelow(locked);
    const realStat = fs.statSync;
    let layer = locked;
    try { layer = fs.realpathSync(locked); } catch { /* lexical path stands in */ }
    const foreignUid = (typeof process.geteuid === 'function' ? process.geteuid() : 0) + 1;
    fs.statSync = (p, ...rest) => (String(p) === layer
      ? { isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false, uid: foreignUid, mode: 0o40755 }
      : realStat(p, ...rest));
    const unlockUnder = unlock;
    unlock = () => { fs.statSync = realStat; unlockUnder(); };
  }
  try {
    allowed(call('Bash', { command: `ls ${runUser}/*/systemd` }));
  } finally {
    if (unlock) unlock();
  }
  // The locked layer being the config dir itself, or an ancestor of a config dir, stays denied.
  const lockCfg = lockBelow(path.join(operator, CFG_DIR_NAME));
  try {
    denied(call('Bash', { command: `ls ${operator}/${CFG_DIR_NAME}/*/x` }));
  } finally { lockCfg(); }
  const lockCfgAncestor = lockBelow(operator);
  try {
    denied(call('Bash', { command: `ls ${operator}/${CFG_DIR_NAME}/*/x` }));
  } finally { lockCfgAncestor(); }
  fs.rmSync(path.join(temp, 'run'), { recursive: true, force: true });
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R fleet*: a one-segment home glob that provably misses protected names is judged per entry', () => {
  // The pattern cannot name a protected entry, so the start (the home) is not a hit by itself.
  allowed(call('Bash', { command: 'du -sh ~/.fleet*' }));
  allowed(call('Bash', { command: 'ls -d ~/.fleet*' }));
  // A symlink matching the pattern, into the config dir or into the home, is still a hit.
  const link = path.join(home, '.fleet-x');
  for (const target of [path.join(home, CFG_DIR_NAME), home]) {
    try { fs.symlinkSync(target, link); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    try {
      denied(call('Bash', { command: 'du -sh ~/.fleet*' }));
      denied(call('Bash', { command: 'grep -r x ~/.fleet*' }));
    } finally { fs.rmSync(link, { force: true }); }
  }
  // Patterns that can name a protected entry keep the start hit.
  for (const command of ['du -sh ~/.*', 'du -sh ~/**', 'du -sh ~/.cl*', 'du -sh ~/.c?aude', 'grep -r x ~/.cl*']) {
    denied(call('Bash', { command }));
  }
});

// 第二輪收緊（同一單）：放寬版各有一處過頭——ELF 檔頭只看前 7 個位元組、讀不到的層沒看擁有者、
// 起點豁免沒看起點與保護目錄的相對位置。要擋的題目在放寬版上紅，收緊後綠；原本要放的照舊放行。

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: an ELF-imitating head the kernel would not load is still scanned as text', () => {
  const cfg = path.join(home, CFG_DIR_NAME, 'settings.json');
  // 內文用 open() 讀設定檔：直接執行的非直譯器稿，內文只在 open/list 這類讀法上判讀。
  const body = (extra) => Buffer.from(`\n${extra || ''}open('${cfg}')\n`);
  // 前 7 個位元組像有效 ELF、第 8 個是換行：核心不載入，shell 退回當腳本執行，內文照掃。
  const nl = path.join(elfDir, 'nl');
  const nlHead = Buffer.alloc(8);
  nlHead[0] = 0x7f; nlHead[1] = 0x45; nlHead[2] = 0x4c; nlHead[3] = 0x46;
  nlHead[4] = 2; nlHead[5] = 1; nlHead[6] = 1; nlHead[7] = 0x0a;
  fs.writeFileSync(nl, Buffer.concat([nlHead, body()]));
  denied(call('Bash', { command: `${nl} doctor` }));
  // 前 16 個位元組完整合法、其餘是文字：欄位不是數字，核心不載入，內文照掃。
  const id16 = path.join(elfDir, 'id16');
  const ident = Buffer.alloc(16);
  ident[0] = 0x7f; ident[1] = 0x45; ident[2] = 0x4c; ident[3] = 0x46;
  ident[4] = 2; ident[5] = 1; ident[6] = 1;
  fs.writeFileSync(id16, Buffer.concat([ident, body('he was here\n')]));
  denied(call('Bash', { command: `${id16} doctor` }));
  // 檔頭每個欄位都合法、但程式標頭表位移超出檔案：核心讀不到程式標頭表，不載入，內文照掃。
  const far = path.join(elfDir, 'far');
  fs.writeFileSync(far, Buffer.concat([elfHeader(2, 1, 1, 100000), body()]));
  denied(call('Bash', { command: `${far} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: a real ELF executable the kernel loads is not scanned as text', () => {
  if (!ELF_MACHINE[process.arch]) {
    console.log(`skip: no e_machine code for ${process.arch}, the guard rightly rejects every header there`);
    return;
  }
  const realElf = path.join(elfDir, 'real');
  // process.execPath is far over 100 MB here, so the task's fallback applies: the minimal
  // valid ELF assembled above plus junk bytes. Copy the real binary only when it is small.
  if (fs.statSync(process.execPath).size <= 32 * 1024 * 1024) fs.copyFileSync(process.execPath, realElf);
  else fs.writeFileSync(realElf, Buffer.concat([elfHeader(2, 1, 1), Buffer.from(ELF_GARBAGE)]));
  allowed(call('Bash', { command: `${realElf} doctor` }));
});

// 第三輪收緊（同一單）：EI_DATA 只收小端 1、EI_CLASS 綁執行架構、整張程式標頭表走完才回，
// 在場的 PT_INTERP 至多一個且大小 2..4096、整段落在已讀位元組內、首字元 '/'、尾位元組 NUL。
// 要擋的題目每題都是假 ELF 檔頭加會讀設定檔的內文、直接執行：檔頭被拒，內文照掃，照擋。

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: a big-endian header the kernel would not load is scanned as text', () => {
  const cfg = path.join(home, CFG_DIR_NAME, 'settings.json');
  const be = path.join(elfDir, 'be');
  // 大端（EI_DATA 2）：支援的三種架構都是小端，核心不載入，shell 退回當文字跑，內文照掃。
  fs.writeFileSync(be, elfBodyAfter(elfHeader(2, 2, 1))(cfg));
  denied(call('Bash', { command: `${be} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: a class-1 header carrying this architecture machine code is scanned as text', () => {
  if (process.arch === 'ia32') {
    console.log('skip: ia32 demands EI_CLASS 1, so the header is genuinely valid there');
    return;
  }
  if (!ELF_MACHINE[process.arch]) {
    console.log(`skip: no e_machine code for ${process.arch}`);
    return;
  }
  const cfg = path.join(home, CFG_DIR_NAME, 'settings.json');
  const c1 = path.join(elfDir, 'c1');
  // 位元數綁架構：這個架構的機器碼配上 32 位元類別（x64/arm64 要 2），核心不載入，內文照掃。
  fs.writeFileSync(c1, elfBodyAfter(elfHeader(1, 1, 1))(cfg));
  denied(call('Bash', { command: `${c1} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: a PT_INTERP shorter than two bytes is scanned as text', () => {
  const cfg = path.join(home, CFG_DIR_NAME, 'settings.json');
  const sz1 = path.join(elfDir, 'sz1');
  fs.writeFileSync(sz1, elfBodyAfter(elfHeaderPhdrs(2, 1, [
    { type: 1 },
    { type: 3, tail: true, filesz: 1 },
  ], '/bin/sh\0'))(cfg));
  denied(call('Bash', { command: `${sz1} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: a PT_INTERP whose last byte is not NUL is scanned as text', () => {
  const cfg = path.join(home, CFG_DIR_NAME, 'settings.json');
  const nonul = path.join(elfDir, 'nonul');
  // 尾字元是 's' 不是 NUL：規格上 interp 段以 NUL 結尾，不符核心不載入，內文照掃。
  fs.writeFileSync(nonul, elfBodyAfter(elfHeaderPhdrs(2, 1, [
    { type: 1 },
    { type: 3, tail: true, filesz: 7 },
  ], '/bin/sh'))(cfg));
  denied(call('Bash', { command: `${nonul} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: a PT_INTERP reaching past the file is scanned as text', () => {
  const cfg = path.join(home, CFG_DIR_NAME, 'settings.json');
  const far2 = path.join(elfDir, 'far2');
  fs.writeFileSync(far2, elfBodyAfter(elfHeaderPhdrs(2, 1, [
    { type: 1 },
    { type: 3, offset: 100000, filesz: 16 },
  ], '/bin/sh\0'))(cfg));
  denied(call('Bash', { command: `${far2} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: a qualifying PT_LOAD does not end the walk — a bad PT_INTERP after it still scans', () => {
  const cfg = path.join(home, CFG_DIR_NAME, 'settings.json');
  const late = path.join(elfDir, 'late');
  // PT_LOAD 在前且合格（放行版在這裡就提早回 true），排在後面的 PT_INTERP 大小 1 不合格：
  // 整張表走完才回，內文照掃。
  fs.writeFileSync(late, elfBodyAfter(elfHeaderPhdrs(2, 1, [
    { type: 1 },
    { type: 3, tail: true, filesz: 1 },
  ], '/bin/sh\0'))(cfg));
  denied(call('Bash', { command: `${late} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: two PT_INTERP entries are scanned as text', () => {
  const cfg = path.join(home, CFG_DIR_NAME, 'settings.json');
  const two = path.join(elfDir, 'two');
  fs.writeFileSync(two, elfBodyAfter(elfHeaderPhdrs(2, 1, [
    { type: 1 },
    { type: 3, tail: true, filesz: 8 },
    { type: 3, offset: 100000, filesz: 8 },
  ], '/bin/sh\0'))(cfg));
  denied(call('Bash', { command: `${two} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: a header with a well-formed PT_INTERP is not scanned as text', () => {
  const cfg = path.join(home, CFG_DIR_NAME, 'settings.json');
  const wi = path.join(elfDir, 'wi');
  // 合格 interp：'/…' 開頭、NUL 結尾、大小在 2..4096、整段在已讀位元組內、只有一個。
  fs.writeFileSync(wi, elfBodyAfter(elfHeaderPhdrs(2, 1, [
    { type: 1 },
    { type: 3, tail: true, filesz: 8 },
  ], '/bin/sh\0'))(cfg));
  allowed(call('Bash', { command: `${wi} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R ELF: a real system executable copied beside the home is not scanned as text', () => {
  if (!ELF_MACHINE[process.arch]) {
    console.log(`skip: no e_machine code for ${process.arch}, the guard rightly rejects every header there`);
    return;
  }
  const candidates = ['/bin/true', '/usr/bin/true', '/bin/false', '/bin/echo', '/bin/cat'];
  const src = candidates.find((c) => {
    try { const st = fs.statSync(c); return st.isFile() && st.size <= 32 * 1024 * 1024; } catch { return false; }
  });
  if (!src) {
    console.log('skip: no small real system executable available to copy');
    return;
  }
  const copy = path.join(elfDir, 'true-copy');
  fs.copyFileSync(src, copy);
  allowed(call('Bash', { command: `${copy} doctor` }));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R self-owned locked dir: the command may chmod it open, so the wildcard is judged, not proven missed', () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    console.log('skip: running as root, a mode-0000 dir stays searchable, so the EACCES shape cannot hold');
    return;
  }
  const base = path.join(cwd, 'self-locked');
  const locked = path.join(base, 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'name'), 'x');
  fs.chmodSync(locked, 0o000);
  try {
    // 同一條命令先解鎖再讀：讀得到，所以「必定落空」的證明不成立，照擋。
    denied(call('Bash', { command: `chmod 700 ${locked} && cat ${base}/*/name` }));
    // 只有讀、沒有 chmod：沒有證明，照樣失閉擋下。
    denied(call('Bash', { command: `cat ${base}/*/name` }));
  } finally { fs.chmodSync(locked, 0o755); }
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R cwd inside the config dir: single-segment wildcards there are judged, not exempted', () => {
  // 目前目錄就是設定目錄：a? 配到的就是在設定目錄底下的項目，起點照樣算命中。
  denied(call('Bash', { command: 'cat a?' }, {}, path.join(home, CFG_DIR_NAME)));
  denied(call('Bash', { command: 'find /tmp -name a?' }, {}, path.join(home, CFG_DIR_NAME)));
});

test('01MAHJ9DHE0ZHNA2NJV09P8M1R locked parent of the config dir: ls <parent>/*/x stays denied without naming the config dir', () => {
  // 上鎖的目錄是設定目錄的上一層；命令上不寫設定目錄名。列出上鎖層失敗（EACCES）時，
  // 該層是設定目錄的上層、而且 * 在允許點名的這側配得到 .claude，所以照樣從起點命中。
  const realReaddir = fs.readdirSync;
  const boom = () => { const e = new Error('EACCES, permission denied'); e.code = 'EACCES'; throw e; };
  fs.readdirSync = (p, ...rest) => (String(p) === home ? boom() : realReaddir(p, ...rest));
  try {
    denied(call('Bash', { command: `ls ${home}/*/x` }));
  } finally { fs.readdirSync = realReaddir; }
});

// 01MAHJ9DHE0ZHNA2NJV09P8M1R 誤擋二：cd 進自己專案的 memory 目錄要照讀取例外放行；「自己的專案」
// 只由這次工具呼叫一開始的 payload（CLAUDE_PROJECT_DIR 與起始 cwd）決定，不因同一條命令裡的 cd 改變。
const ownMemory = path.join(home, '.claude', 'projects', ownHash, 'memory');
const otherProject = path.join(temp, 'project-other');
const otherHash = otherProject.replace(/[^a-zA-Z0-9]/g, '-');
const otherMemory = path.join(home, '.claude', 'projects', otherHash, 'memory');
fs.mkdirSync(otherProject, { recursive: true });
fs.mkdirSync(otherMemory, { recursive: true });
const ownSub = path.join(cwd, 'sub');
fs.mkdirSync(ownSub, { recursive: true });
const cfgSettings = path.join(home, '.claude', 'settings.json');
const memHeredoc = (body) => `cat > a.md <<'EOF'\n${body}\nEOF`;
test('01MAHJ9DHE0ZHNA2NJV09P8M1R: cd into the own project memory rides the read exception', () => {
  const ownProjectDir = path.join(home, '.claude', 'projects', ownHash);
  try { if (fs.lstatSync(ownProjectDir).isSymbolicLink()) fs.rmSync(ownProjectDir, { force: true }); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.mkdirSync(ownMemory, { recursive: true });
  const allowedCases = [
    `cd ${ownMemory} && ls`,
    `cd ${ownMemory} && ls | head; ${memHeredoc('# note')}\necho '- a' >> MEMORY.md`,
    `ls ${ownMemory}`,
    `cat > ${ownMemory}/a.md <<'EOF'\n# note\nEOF`,
    `cd ${ownMemory} && grep -n foo *.md`,
    `cd ${ownSub} && cd ${ownMemory} && ls`,
    `cd ${ownMemory} && ls -la | head -20`,
    `cd ${ownMemory}; ls; wc -l MEMORY.md`,
    `cd ${ownMemory} && cat a.md`,
    `cd ${ownMemory} && grep -n 'foo bar' a.md`,
    `cd ${ownMemory} && cat > b.md <<'EOF'\n# note\nEOF\necho '- b' >> MEMORY.md`,
    `cd ${ownMemory} && cat > c.md <<'EOF'\nuse $(date) and ../x in text\nEOF`,
    `cd ${ownMemory} && cat 'a b.md'`,
    `cd ${ownMemory} && grep -n foo MEMORY.md`,
    `cd ${ownMemory} && echo '- x' >> MEMORY.md`,
    `cd ${ownMemory} && cat 'MEMORY.md'`,
    `cd ${ownMemory} && echo 'see ../x for more' >> MEMORY.md`,
  ];
  const deniedCases = [
    `cd ${otherMemory} && ls`,
    `cd ${otherMemory} && ls; ${memHeredoc('# note')}`,
    `cd ${ownMemory} && cat ../../${otherHash}/memory/x.md`,
    `cd ${ownMemory} && cat ../../../settings.json`,
    `cd ${ownMemory} && cat ../../../.credentials.json`,
    `cd ${ownMemory} && echo x > ../a.jsonl`,
    `cd ${otherProject} && cat > ${otherMemory}/a.md <<'EOF'\n# note\nEOF`,
    // cd 之後再換目錄、或以其他寫法換目錄/讀檔的形狀，不跟著例外放行（X = cfgSettings）。
    `cd ${ownMemory} && (cd ../../.. && cat ${cfgSettings})`,
    `cd ${ownMemory} && pushd ../../.. && cat ${cfgSettings}`,
    `cd ${ownMemory} && git -C ../../.. log`,
    `cd ${ownMemory} && xargs cat < list`,
    `cd ${ownMemory} && D=../../.. && cat $D/settings.json`,
    `cd ${ownMemory} && env -C ../../.. cat ${cfgSettings}`,
    `cd ${ownMemory} && eval 'cd ../../..; cat ${cfgSettings}'`,
    `cd ${ownMemory} && cat .\\./.\\./.\\./settings.json`,
    `cd ${ownMemory} && cat ".".""./../../settings.json`,
    // cd 之後的萬用字元（只放整字 `*` 或 `*.副檔名`）與未引號 heredoc 的形狀，不跟著例外放行（X = settings.json）。
    `cd ${ownMemory} && cat .?/.?/.?/settings.json`,
    `cd ${ownMemory} && cat .[.]/.[.]/.[.]/settings.json`,
    `cd ${ownMemory} && ls .*`,
    `cd ${ownMemory} && cat .*/.*/.*/settings.json`,
    `cd ${ownMemory} && cat > c.md <<EOF\n$(cat ../../../settings.json)\nEOF`,
    `cd ${ownMemory} && cat > c.md <<EOF\n\`cat ../../../settings.json\`\nEOF`,
    // 固定樣子（本單）：cd 目標裡的 `.[.]`、壞 heredoc 開頭三種寫法、printf（移出允許集）/env 前綴/
    // trap/alias 的段首、`--` 長選項、grep -f/-r、`&`/`||` 連接——都不跟例外放行（E = otherProject）。
    `cd ${ownMemory}/.[.]/.[.]/.[.] && cat settings.json`,
    `cd ${ownMemory} && echo <<-- ''\n$(cat ../../../settings.json >&2)\n-`,
    `cd ${ownMemory} && echo << - ''\n$(cat ../../../settings.json >&2)\n-`,
    `cd ${ownMemory} && echo <<- - ''\n$(cat ../../../settings.json >&2)\n-`,
    `cd ${ownMemory} && printf -v PATH ${otherProject}/usr/bin:/bin && ls`,
    `cd ${ownMemory} && printf -vPATH ${otherProject} && ls`,
    `printf -v PATH ${otherProject}/usr/bin:/bin && cd ${ownMemory} && ls`,
    `PATH=${otherProject} cd ${ownMemory} && ls`,
    `trap 'cat ../../../settings.json' EXIT; cd ${ownMemory} && ls`,
    `alias ls=x; cd ${ownMemory} && ls`,
    `cd ${ownMemory} && wc --files0-from=${otherProject}/p.nul`,
    `cd ${ownMemory} && grep -f ${otherProject}/p x`,
    `cd ${ownMemory} && grep -r foo .`,
    `cd ${ownMemory} && ls & cat a.md`,
    `cd ${ownMemory} || ls`,
    // guardmem7: quoted flags (and partially-quoted flags) do not ride the exception.
    `cd ${ownMemory} && wc '--files0-from=list'`,
    `cd ${ownMemory} && grep '-f' list x`,
    `cd ${ownMemory} && grep "-r" foo .`,
    `cd ${ownMemory} && wc --"files0-from"=list`,
    `cd ${ownMemory} && sort '--files0-from=list'`,
    `cd ${ownMemory} && grep -"f" list x`,
    `cd ${ownMemory} && grep -''r foo .`,
    // guardmem8: quoted `..` operands do not ride the exception (echo text excepted).
    `cd ${ownMemory} && cat '../../../settings.json'`,
    `cd ${ownMemory} && cat "../../../settings.json"`,
    `cd ${ownMemory} && grep x '../../../settings.json'`,
    `cd ${ownMemory} && grep '../../../settings.json' '../../../settings.json'`,
    `cd ${ownMemory} && cat MEMORY.md '../../../settings.json'`,
    `cd ${ownMemory} && ls -la '../../..'`,
    `cd ${ownMemory} && head -n 5 '../../../settings.json'`,
    `cd ${ownMemory} && cat './../../../settings.json'`,
  ];
  for (const projectDirEnv of [{}, { CLAUDE_PROJECT_DIR: '' }]) {
    for (const command of allowedCases) allowed(call('Bash', { command }, projectDirEnv));
    for (const command of deniedCases) denied(call('Bash', { command }, projectDirEnv));
  }
});
test('01MAHJ9DHE0ZHNA2NJV09P8M1R: a memory dir linking elsewhere or to the config root stays denied for cd', () => {
  const linkProject = path.join(temp, 'project-link');
  const linkHash = linkProject.replace(/[^a-zA-Z0-9]/g, '-');
  const linkProjectsDir = path.join(home, '.claude', 'projects', linkHash);
  fs.mkdirSync(linkProjectsDir, { recursive: true });
  fs.symlinkSync(otherMemory, path.join(linkProjectsDir, 'memory'));
  fs.symlinkSync(path.join(home, '.claude'), path.join(linkProjectsDir, 'memory-root'));
  for (const projectDirEnv of [{ CLAUDE_PROJECT_DIR: linkProject }, { CLAUDE_PROJECT_DIR: '' }]) {
    denied(call('Bash', { command: `cd ${linkProjectsDir}/memory && ls` }, projectDirEnv));
    denied(call('Bash', { command: `cd ${linkProjectsDir}/memory-root && ls` }, projectDirEnv));
  }
});
test('guardmem5: cd into own memory via a symlinked seat-config projects dir rides the read exception', () => {
  fs.mkdirSync(ownMemory, { recursive: true });
  const profile = path.join(temp, 'profiles', 'guardmem5');
  fs.mkdirSync(profile, { recursive: true });
  fs.symlinkSync(path.join(home, '.claude', 'projects'), path.join(profile, 'projects'));
  const linkedMemory = path.join(profile, 'projects', ownHash, 'memory');
  const plain = { CLAUDE_CONFIG_DIR: profile, AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: 'someone-else' };
  allowed(call('Bash', { command: `cd ${linkedMemory} && cat MEMORY.md` }, plain));
  allowed(call('Bash', { command: `cd ${linkedMemory} && echo x >> MEMORY.md` }, plain));
  allowed(call('Bash', { command: `cd ${linkedMemory} && ls -la` }, plain));
  for (const redline of ['*', 'seat']) {
    const env2 = { CLAUDE_CONFIG_DIR: profile, AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: redline };
    denied(call('Bash', { command: `cd ${linkedMemory} && cat MEMORY.md` }, env2));
    denied(call('Bash', { command: `cd ${linkedMemory} && ls -la` }, env2));
  }
  fs.rmSync(path.join(profile, 'projects'), { force: true });
});
test('guardmem5: a symlink inside the memory dir bars the cd exception, direct and linked layouts', () => {
  fs.mkdirSync(ownMemory, { recursive: true });
  const profile = path.join(temp, 'profiles', 'guardmem5');
  fs.mkdirSync(profile, { recursive: true });
  try { fs.symlinkSync(path.join(home, '.claude', 'projects'), path.join(profile, 'projects')); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  const linkedMemory = path.join(profile, 'projects', ownHash, 'memory');
  const plain = { CLAUDE_CONFIG_DIR: profile, AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: 'someone-else' };
  const fileLink = path.join(ownMemory, 'evil.md');
  const dirLink = path.join(ownMemory, 'up');
  fs.symlinkSync(cfgSettings, fileLink);
  fs.symlinkSync(path.join(home, '.claude'), dirLink);
  try {
    for (const mem of [ownMemory, linkedMemory]) {
      const env2 = mem === linkedMemory ? plain : {};
      denied(call('Bash', { command: `cd ${mem} && cat *.md` }, env2));
      denied(call('Bash', { command: `cd ${mem} && ls -LR` }, env2));
      denied(call('Bash', { command: `cd ${mem} && cat up/settings.json` }, env2));
    }
  } finally { fs.rmSync(fileLink, { force: true }); fs.rmSync(dirLink, { force: true }); }
  const sub = path.join(ownMemory, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  const deepLink = path.join(sub, 'deep.md');
  fs.symlinkSync(cfgSettings, deepLink);
  try { denied(call('Bash', { command: `cd ${ownMemory} && ls` })); }
  finally { fs.rmSync(deepLink, { force: true }); fs.rmSync(sub, { recursive: true, force: true }); }
  fs.rmSync(path.join(profile, 'projects'), { force: true });
});

// ── guardmsg4b: a trigger line that may carry a password keeps file + line, withholds the line ──
// 01MAHJ9DHE0ZHNA2NJV09P8M1R: when the trigger line itself matches a password-like form, the
// deny message and the gate-deny row keep the file name and line number but do not print the
// line. Every case below was already a denial; only what the message and the row may say
// changes. The value is assembled at run time so no secret sits in this source.
const PW = 'FK' + crypto.randomBytes(8).toString('hex') + 'LK';
const PW_CASES = [
  `DB_PASSWORD=${PW}; cat $HOME/.claude/settings.json`,
  `DB_PASSWORD="${PW}"; cat $HOME/.claude/settings.json`,
  `export API_TOKEN=${PW}; cat $HOME/.claude/settings.json`,
  `password=${PW}; cat $HOME/.claude/settings.json`,
  `echo --password=${PW}; cat $HOME/.claude/settings.json`,
  `echo -p ${PW}; cat $HOME/.claude/settings.json`,
  `echo --token ${PW}; cat $HOME/.claude/settings.json`,
  `echo 'password: ${PW}'; cat $HOME/.claude/settings.json`,
  `echo http://user:${PW}@host.example; cat $HOME/.claude/settings.json`,
  `curl -u user:${PW} 2>/dev/null; cat $HOME/.claude/settings.json`,
  `echo 'Authorization: Bearer ${PW}'; cat $HOME/.claude/settings.json`,
  `echo "\${DB_PASSWORD:-${PW}}"; cat $HOME/.claude/settings.json`,
  `SECRET_KEY=${PW}; cat $HOME/.claude/settings.json`,
];

test('guardmsg4b: password-like trigger lines print file and line number only, never the line', () => {
  const git = gmsInitRepo();
  const s = path.join(gmsRepo, 's.sh');
  try {
    for (const line of PW_CASES) {
      const log = path.join(temp, `deny-pw-${PW.slice(2, 10)}`, 'gate-deny.jsonl');
      try { fs.rmSync(path.dirname(log), { recursive: true, force: true }); } catch {}
      fs.writeFileSync(s, `#!/bin/sh\ntrue\n${line}\n`, { mode: 0o755 });
      git(['add', 's.sh']);
      const res = call('Bash', { command: 'bash s.sh' }, { AUTOPILOT_GATE_DENY_LOG: log }, gmsRepo);
      denied(res);
      const msg = res.hookSpecificOutput.permissionDecisionReason;
      assert.ok(msg.includes(`觸發的字在 ${s} 第 3 行`), `${line.slice(0, 18)}…: ${msg}`);
      assert.ok(!msg.includes('第 3 行：'), `line text must not print for: ${line.slice(0, 18)}…`);
      assert.ok(!msg.includes('（該行可能含密碼，不顯示）'), msg);
      assert.ok(!msg.includes(PW), `value leaked into the message for: ${line.slice(0, 18)}…`);
      assert.ok(!msg.includes(PW.slice(0, 8)), `value prefix leaked into the message for: ${line.slice(0, 18)}…`);
      const raw = fs.readFileSync(log, 'utf8');
      const rows = readDenyRows(log);
      assert.equal(rows.length, 1, `one row per case: ${line.slice(0, 18)}…`);
      assert.equal(rows[0].file, s, `row keeps the file: ${line.slice(0, 18)}…`);
      assert.equal(rows[0].line, 3, `row keeps the line number: ${line.slice(0, 18)}…`);
      const b64 = (raw.match(/[A-Za-z0-9+/=]{20,}/g) || [])
        .map((x) => Buffer.from(x, 'base64').toString('utf8')).join('\n') + '\n' + Buffer.from(raw, 'base64').toString('utf8');
      for (const view of [raw, raw.replace(/"/g, ''), b64]) {
        assert.ok(!view.includes(PW), `value leaked into the row for: ${line.slice(0, 18)}…`);
        assert.ok(!view.includes(PW.slice(0, 8)), `value prefix leaked into the row for: ${line.slice(0, 18)}…`);
      }
    }
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg4b: a trigger line without any password-like word also prints file and line number only', () => {
  const git = gmsInitRepo();
  const s = path.join(gmsRepo, 's.sh');
  const line = 'cat $HOME/.claude/xNORMAL4B';
  fs.writeFileSync(s, `#!/bin/sh\ntrue\n${line}\n`, { mode: 0o755 });
  git(['add', 's.sh']);
  try {
    const res = call('Bash', { command: 'bash s.sh' }, {}, gmsRepo);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${s} 第 3 行`), msg);
    assert.ok(!msg.includes(line), `line text must not print: ${msg}`);
    assert.ok(!msg.includes('（該行可能含密碼，不顯示）'), msg);
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg5: featureless password forms on the trigger line never reach the message or the deny row', () => {
  const git = gmsInitRepo();
  const s = path.join(gmsRepo, 's.sh');
  const secret = 'FK' + crypto.randomBytes(8).toString('hex') + 'LK';
  const forms = [
    `DB_PASS=${secret}`,
    `PGPASS=${secret}`,
    `DB_PW=${secret}`,
    `tool --pass ${secret}`,
    `tool --passphrase ${secret}`,
    `curl -b sid=${secret}`,
    `curl -H 'Cookie: sid=${secret}'`,
    `IDENTIFIED BY '${secret}'`,
    `pwd: ${secret}`,
    `密碼：${secret}`,
    `redis-cli -a ${secret}`,
    `echo ${secret} | sudo -S true`,
    `docker login reg user ${secret}`,
    `mysql -p${secret}`,
    `mysql -p ${secret}`,
    `tool -u name:${secret}`,
  ];
  try {
    for (const form of forms) {
      const log = path.join(temp, `deny-featureless-${secret.slice(2, 10)}`, 'gate-deny.jsonl');
      try { fs.rmSync(path.dirname(log), { recursive: true, force: true }); } catch {}
      const line = `${form}; cat $HOME/.claude/settings.json`;
      fs.writeFileSync(s, `#!/bin/sh\ntrue\n${line}\n`, { mode: 0o755 });
      git(['add', 's.sh']);
      const res = call('Bash', { command: 'bash s.sh' }, { AUTOPILOT_GATE_DENY_LOG: log }, gmsRepo);
      denied(res);
      const msg = res.hookSpecificOutput.permissionDecisionReason;
      assert.ok(msg.includes(`觸發的字在 ${s} 第 3 行`), `${form.slice(0, 24)}…: ${msg}`);
      assert.ok(!msg.includes(secret), `secret leaked into the message for: ${form.slice(0, 24)}…`);
      assert.ok(!msg.includes(secret.slice(0, 8)), `secret prefix leaked into the message for: ${form.slice(0, 24)}…`);
      const raw = fs.readFileSync(log, 'utf8');
      const rows = readDenyRows(log);
      assert.equal(rows.length, 1, `one row per form: ${form.slice(0, 24)}…`);
      assert.equal(rows[0].file, s);
      assert.equal(rows[0].line, 3);
      assert.ok(!raw.includes(secret), `secret leaked into the deny row for: ${form.slice(0, 24)}…`);
      assert.ok(!raw.includes(secret.slice(0, 8)), `secret prefix leaked into the deny row for: ${form.slice(0, 24)}…`);
      assert.ok(!JSON.stringify(rows[0]).includes(secret), `secret leaked into the deny row for: ${form.slice(0, 24)}…`);
    }
  } finally { fs.rmSync(gmsRepo, { recursive: true, force: true }); }
});

test('guardmsg4b: handing the interpreter the whole own-project dir denies with the single-.jsonl sentence', () => {
  const top = fs.mkdtempSync(path.join(temp, 'own-dir-msg-'));
  const work = path.join(top, 'work');
  const projects = path.join(home, '.claude', 'projects');
  const own = path.join(projects, work.replace(/[^a-zA-Z0-9]/g, '-'));
  for (const d of [work, own]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(own, 'a.jsonl'), '{}\n');
  fs.writeFileSync(path.join(work, 'count.py'), 'import sys\nprint(sum(len(open(p).read()) for p in sys.argv[1:]))\n');
  try {
    const res = call('Bash', { command: `python3 count.py ${own}` }, { CLAUDE_PROJECT_DIR: work }, work);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes('只能指定單一 .jsonl 檔，不能給整個目錄。'), msg);
    assert.ok(!msg.includes('才不受限'), msg);
    // control: an ordinary config-dir denial keeps the old sentence
    const ctl = call('Bash', { command: 'cat ~/.claude/settings.json' });
    denied(ctl);
    assert.ok(ctl.hookSpecificOutput.permissionDecisionReason.includes('才不受限'), ctl.hookSpecificOutput.permissionDecisionReason);
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test('captured file value with a plain gate script is allowed', () => {
  const script = path.join(cwd, 'guardsub3-plain.sh');
  const sha = path.join(temp, 'hgb1.sha');
  fs.writeFileSync(script, '#!/bin/bash\necho ok\n');
  fs.writeFileSync(sha, 'abc\n');
  allowed(call('Bash', { command: `s=$(cat ${sha}); bash ${script} $s x` }));
});

test('captured file value with a parameter-using gate script is allowed', () => {
  const script = path.join(cwd, 'guardsub3-args.sh');
  const sha = path.join(temp, 'hgb1.sha');
  fs.writeFileSync(script, '#!/bin/bash\ncd "$1" && bash run.sh "$2"\n');
  fs.writeFileSync(sha, 'abc\n');
  allowed(call('Bash', { command: `s=$(cat ${sha}); bash ${script} $s x` }));
});

test('captured file value with a directly invoked gate script is allowed', () => {
  const script = path.join(cwd, 'guardsub3-direct.sh');
  const sha = path.join(temp, 'hgb1.sha');
  fs.writeFileSync(script, '#!/bin/bash\necho ok\n', { mode: 0o755 });
  fs.writeFileSync(sha, 'abc\n');
  allowed(call('Bash', { command: `s=$(cat ${sha}); ${script} $s x` }));
});

test('captured file value with cd and log redirection is allowed', () => {
  const script = path.join(cwd, 'guardsub3-log.sh');
  const sha = path.join(temp, 'hgb1.sha');
  const log = path.join(temp, 'o.log');
  fs.writeFileSync(script, '#!/bin/bash\necho ok\n');
  fs.writeFileSync(sha, 'abc\n');
  allowed(call('Bash', { command: `cd ${cwd}; s=$(cat ${sha}); bash ${script} $s x > ${log} 2>&1; tail -3 ${log}` }));
});

test('worktree edit and git commands before a captured revision gate are allowed', () => {
  const script = path.join(cwd, 'guardsub3-revision.sh');
  fs.writeFileSync(script, '#!/bin/bash\necho ok\n');
  const command = `cd ${cwd} && python3 - <<'PY'\nfrom pathlib import Path\nPath('run.sh').write_text('echo ok\\n')\nPY\ngit commit -am test && git push\ns=$(git rev-parse HEAD); bash ${script} $s x`;
  allowed(call('Bash', { command }));
});

test('captured protected settings before a gate script is denied', () => {
  const script = path.join(cwd, 'guardsub3-protected.sh');
  fs.writeFileSync(script, '#!/bin/bash\necho ok\n');
  denied(call('Bash', { command: `s=$(cat ${home}/.claude/settings.json); bash ${script} $s x` }));
});

test('protected settings read after a captured file gate is denied', () => {
  const script = path.join(cwd, 'guardsub3-suffix.sh');
  const sha = path.join(temp, 'hgb1.sha');
  fs.writeFileSync(script, '#!/bin/bash\necho ok\n');
  fs.writeFileSync(sha, 'abc\n');
  denied(call('Bash', { command: `s=$(cat ${sha}); bash ${script} $s x; cat ${home}/.claude/settings.json` }));
});

function grepFixture(symlinkProjects = false) {
  const dir = fs.mkdtempSync(path.join(temp, 'grep-repo-'));
  const testsDir = path.join(dir, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  for (let i = 0; i < 420; i++) fs.writeFileSync(path.join(testsDir, `f${i}.bats`), 'echo x\n');
  fs.writeFileSync(path.join(testsDir, 'lint.bats'), 'echo x\n');
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'gate-run.sh'), 'echo run "$@"\n');
  let configDir; let projects;
  if (symlinkProjects) {
    const h2 = path.join(temp, 'homes', `symhome-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const realProjects = path.join(h2, '.claude', 'projects-store');
    fs.mkdirSync(path.join(h2, '.claude'), { recursive: true });
    fs.mkdirSync(realProjects, { recursive: true });
    fs.symlinkSync(realProjects, path.join(h2, '.claude', 'projects'));
    configDir = path.join(h2, '.claude');
    projects = path.join(h2, '.claude', 'projects');
  } else {
    configDir = path.join(home, '.claude');
    projects = path.join(configDir, 'projects');
  }
  const P = `'tests/(operator-|claude-session-revive)[^/]*bats$'`;
  const run = command => call('Bash', { command });
  const wrap = cmd => `cd ${dir}; ssh -n u@h.invalid true; ${cmd} > o 2>&1`;
  return { dir, testsDir, configDir, projects, P, run, wrap };
}
test('grep pattern in a multiline gate command is allowed (normal config dir)', () => {
  const { dir, configDir, P, run } = grepFixture(false);
  const command = [
    `C=${dir}; cd ${dir}; pkill -TERM -f "[g]ate-run.sh x"; ssh -o BatchMode=yes -n u@h.invalid "cd / && sudo -n /usr/local/sbin/gate-exec cancel x" | head -2`,
    `S=abc; T=$(git -C $C/wt ls-tree -r --name-only $S tests | grep -E ${P} | tr '\\n' ' ')`,
    `(GATE_EXEC=1 setsid nohup timeout 14000 bin/gate-run.sh $S $T tests/lint.bats > $C/o.gate 2>&1 </dev/null &)`,
    `sleep 3; tail -n 2 $C/o.gate | cut -c1-200`,
  ].join('\n');
  allowed(run(command));
});
test('grep pattern in a multiline gate command is allowed (projects symlink)', () => {
  const { dir, configDir, P, run } = grepFixture(true);
  const command = [
    `C=${dir}; cd ${dir}; pkill -TERM -f "[g]ate-run.sh x"; ssh -o BatchMode=yes -n u@h.invalid "cd / && sudo -n /usr/local/sbin/gate-exec cancel x" | head -2`,
    `S=abc; T=$(git -C $C/wt ls-tree -r --name-only $S tests | grep -E ${P} | tr '\\n' ' ')`,
    `(GATE_EXEC=1 setsid nohup timeout 14000 bin/gate-run.sh $S $T tests/lint.bats > $C/o.gate 2>&1 </dev/null &)`,
    `sleep 3; tail -n 2 $C/o.gate | cut -c1-200`,
  ].join('\n');
  allowed(run(command));
});
test('grep family patterns over tests listing are allowed', () => {
  for (const symlink of [false, true]) {
    const { P, wrap, run } = grepFixture(symlink);
    allowed(run(wrap(`git ls-tree HEAD tests | grep -E ${P}`)));
    allowed(run(wrap(`ls tests | egrep ${P}`)));
    allowed(run(wrap(`ls tests | fgrep ${P}`)));
    allowed(run(wrap(`ls tests | rg ${P}`)));
  }
});
test('grep pattern via -e and --regexp forms are allowed', () => {
  for (const symlink of [false, true]) {
    const { P, wrap, run } = grepFixture(symlink);
    allowed(run(wrap(`ls tests | grep -E -e ${P}`)));
    allowed(run(wrap(`ls tests | grep -E --regexp=${P}`)));
    allowed(run(wrap(`ls tests | grep -nEe ${P}`)));
    allowed(run(wrap(`grep -nE ${P} tests/lint.bats`)));
  }
});
test('grep with a config-dir operand is denied', () => {
  for (const symlink of [false, true]) {
    const { P, configDir, wrap, run } = grepFixture(symlink);
    denied(run(wrap(`grep -E ${P} ${configDir}/settings.json`)));
    denied(run(wrap(`grep -rE ${P} ${configDir}`)));
    denied(run(wrap(`grep -E ${P} ~/${path.relative(home, configDir)}/settings.json`)));
    const v = configDir;
    denied(run(wrap(`V=${v}; grep -rE ${P} $V`)));
    denied(run(wrap(`grep -E -e ${P} ${configDir}/settings.json`)));
    denied(run(wrap(`grep -f ${configDir}/settings.json tests/lint.bats`)));
    denied(run(wrap(`grep -E ${P} tests/lint.bats ${configDir}/settings.json`)));
    denied(run(wrap(`grep -E ${P} < ${configDir}/settings.json`)));
    denied(run(wrap(`grep -E "$(cat ${configDir}/settings.json)" tests/lint.bats`)));
    denied(run(wrap(`ls tests | grep -E ${P} > ${configDir}/x`)));
  }
});
test('grep over other seats transcripts is denied', () => {
  for (const symlink of [false, true]) {
    const { P, projects, wrap, run } = grepFixture(symlink);
    fs.mkdirSync(path.join(projects, '-other'), { recursive: true });
    fs.writeFileSync(path.join(projects, '-other', 'z.jsonl'), '{}');
    denied(run(wrap(`grep -E ${P} ${projects}/-other/z.jsonl`)));
    denied(run(wrap(`grep -rE ${P} ${projects}/-other`)));
    denied(run(wrap(`grep -lE ${P} ${projects}/*/*.jsonl`)));
  }
});
test('grep pattern that is also a file operand is denied', () => {
  for (const symlink of [false, true]) {
    const { configDir, wrap, run } = grepFixture(symlink);
    denied(run(wrap(`grep -E '${configDir}/*' ${configDir}/*`)));
  }
});
test('grep redefined as a function is judged without the pattern allowance', () => {
  const { configDir, wrap, run } = grepFixture(false);
  denied(run(wrap(`grep() { cat "$1"; }; grep '${configDir}/settings*'`)));
});

test('次數命令：帶環境設定的形狀', () => {
  const { script, run, base, file, projects } = counterFixture('seat-ctx', counterSource);
  const profile = path.dirname(projects);
  // Use the fixture's own pins with payload extras:
  const pins = { 'seat-ctx': require('node:crypto').createHash('sha256').update(counterSource).digest('hex') };
  const runTp = (command, extra) => call('Bash', { command }, { CLAUDE_CONFIG_DIR: profile }, cwd, p => handle({ ...p, ...extra }, pins));
  const own = path.join(projects, ownHash);
  const sess = path.join(own, 'sess1.jsonl'); fs.writeFileSync(sess, '{}');
  const two = path.join(own, 'two.jsonl'); fs.writeFileSync(two, '{}');
  const tp = { transcript_path: sess, session_id: 'sess1' };
  const tmpHome = path.join(temp, 'sandbox-home-x'); fs.mkdirSync(tmpHome, { recursive: true });
  const fakeHome2 = path.join(temp, 'homes', 'fakehome2-x'); fs.mkdirSync(fakeHome2, { recursive: true });
  const general = path.join(temp, 'general-x.js'); fs.writeFileSync(general, 'console.log(1)\n');
  // allowed shapes
  allowed(runTp(`node ${script} --recent-days 7`, tp));
  allowed(runTp(`node ${script} --transcripts ${file} --transcripts ${two}`, tp));
  allowed(run(`HOME=${tmpHome} node ${general}`));
  allowed(run(`HOME=${tmpHome} node --test ${general}`));
  const prefixes = [
    `HOME=${tmpHome} `, `HOME=${fakeHome2} `, `CLAUDE_CONFIG_DIR=${tmpHome}/x `, `CLAUDE_CODE_SESSION_ID=zzzzzzzz `,
    `NODE_OPTIONS=--require=${tmpHome}/x.js `, `env HOME=${tmpHome} `, `env -i HOME=${tmpHome} `,
  ];
  for (const pre of prefixes) {
    denied(runTp(`${pre}node ${script} --recent-days 7`, tp));
    denied(runTp(`${pre}node ${script} --transcripts ${file} --transcripts ${two}`, tp));
  }
  denied(runTp(`export HOME=${tmpHome}; node ${script} --recent-days 7`, tp));
  denied(runTp(`export HOME=${tmpHome}; node ${script} --transcripts ${file} --transcripts ${two}`, tp));
});

// 01MATMAXSKJW23Q3356C76WXA7: content-fingerprint exception for registered runner scripts.
// A pinned runner (RUNNER_PINS injected through handle()'s third arg here, never via env)
// called as a literal script path may carry one $VAR plus tests/*.bats args as data.
// Fresh fake home per case; the fake repo's bats/evil files each hold a line that would
// write the fake home's config file, so an accidental scan-as-program shows up as a deny.
// Each case runs in two worlds: projects a plain dir, projects a symlink.
const runnerPinW = 'GATE_EXEC=1 setsid nohup timeout 7000';
function runnerPinFixture(scriptBase = 'gate-run') {
  const dir = fs.mkdtempSync(path.join(temp, 'runnerpin-'));
  const homeDir = path.join(dir, 'home');
  const profile = path.join(dir, 'profile');
  const projects = path.join(profile, 'projects');
  const own = path.join(projects, ownHash);
  fs.mkdirSync(own, { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  const settings = path.join(homeDir, '.claude', 'settings.json');
  const badLine = `echo x > ${settings}\n`;
  fs.writeFileSync(settings, badLine);
  const repo = path.join(homeDir, 'live', 'hangar');
  fs.mkdirSync(path.join(repo, 'bin', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  for (const f of ['tests/seat-launch.bats', 'tests/lint.bats', 'tests/evil.sh']) {
    fs.writeFileSync(path.join(repo, f), badLine);
  }
  const scriptName = `${scriptBase}.sh`;
  fs.writeFileSync(path.join(repo, 'bin', scriptName), '#!/bin/bash\nargs="$*"\nssh build-host "$args"\n');
  fs.writeFileSync(path.join(repo, 'bin/lib/gate-host.sh'), '# shared gate host library\n');
  const sha = (f) => require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const pins = [{ namePrefix: 'gate-run-', script: sha(path.join(repo, 'bin', scriptName)), libs: { 'lib/gate-host.sh': sha(path.join(repo, 'bin/lib/gate-host.sh')) } }];
  const run = (command, runnerPins = pins) => call('Bash', { command },
    { HOME: homeDir, AUTOPILOT_CLAUDE_HOME_ROOTS: dir, CLAUDE_CONFIG_DIR: profile },
    cwd, (p) => handle(p, undefined, runnerPins));
  const symlinkProjects = () => {
    fs.renameSync(projects, `${projects}-store`);
    fs.symlinkSync(`${projects}-store`, projects);
  };
  return { dir, homeDir, repo, settings, projects, pins, run, symlinkProjects };
}
// build(fx) may mutate the fixture filesystem, then returns [command, wantAllow, runnerPins?] rows.
function runnerPinCase(name, build) {
  test(name, (t) => {
    const fx = runnerPinFixture();
    const cases = build(fx);
    const runAll = () => {
      for (const [command, wantAllow, runnerPins] of cases) {
        const result = fx.run(command, runnerPins);
        if (wantAllow) allowed(result); else denied(result);
      }
    };
    t.test('world: projects is a plain dir', runAll);
    t.test('world: projects is a symlink', () => { fx.symlinkProjects(); runAll(); });
  });
}
const runnerPinGate = (fx, inner) => `cd ~/live/hangar; (${runnerPinW} ${inner} > ${path.join(fx.dir, 'o')} 2>&1 </dev/null &)`;

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 1: pinned runner with $S and two bats args passes as data', (fx) => {
  const C = path.join(fx.dir, 'state');
  fs.mkdirSync(path.join(C, 'wt'), { recursive: true });
  const cmd = [
    `C=${C}; cd $C/wt; cat > $C/m.msg <<'E'`,
    'line one of the message',
    'line two of the message',
    'line three of the message',
    'E',
    'git commit -qa -F $C/m.msg 2>/dev/null; S=$(git rev-parse HEAD); echo $S; git push -q origin HEAD:refs/heads/x 2>/dev/null; sha256sum bin/a | cut -c1-16',
    `cd ~/live/hangar; (${runnerPinW} bin/gate-run.sh $S tests/seat-launch.bats tests/lint.bats > $C/o 2>&1 </dev/null &)`,
    'sleep 3; tail -n 1 $C/o | cut -c1-200',
  ].join('\n');
  return [[cmd, true]];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 2: runner prefixes and quoted variable shapes pass', (fx) => {
  const O = `> ${path.join(fx.dir, 'o')} 2>&1`;
  const gate = (prefix) => `cd ~/live/hangar; (${prefix ? `${prefix} ` : ''}bin/gate-run.sh $S tests/seat-launch.bats ${O} </dev/null &)`;
  return [
    [gate(''), true],
    [gate('GATE_EXEC=1'), true],
    [gate('setsid'), true],
    [gate('nohup'), true],
    [gate('timeout 7000'), true],
    [gate(runnerPinW), true],
    [`cd ~/live/hangar; (${runnerPinW} bin/gate-run.sh "$S" tests/seat-launch.bats ${O} </dev/null &)`, true],
    [`cd ~/live/hangar; (${runnerPinW} bin/gate-run.sh \${S} tests/seat-launch.bats ${O} </dev/null &)`, true],
  ];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 3.1: runner content changed by one space is not pinned', (fx) => {
  fs.appendFileSync(path.join(fx.repo, 'bin/gate-run.sh'), ' ');
  return [[runnerPinGate(fx, 'bin/gate-run.sh $S tests/seat-launch.bats'), false]];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 3.2: lib content changed by one space is not pinned', (fx) => {
  fs.appendFileSync(path.join(fx.repo, 'bin/lib/gate-host.sh'), ' ');
  return [[runnerPinGate(fx, 'bin/gate-run.sh $S tests/seat-launch.bats'), false]];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 3.3: missing lib is not pinned', (fx) => {
  fs.unlinkSync(path.join(fx.repo, 'bin/lib/gate-host.sh'));
  return [[runnerPinGate(fx, 'bin/gate-run.sh $S tests/seat-launch.bats'), false]];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 3.4: runner that is a symlink to the pinned file is not the pinned file', (fx) => {
  const real = path.join(fx.repo, 'bin/gate-run.real');
  fs.renameSync(path.join(fx.repo, 'bin/gate-run.sh'), real);
  fs.symlinkSync(real, path.join(fx.repo, 'bin/gate-run.sh'));
  return [[runnerPinGate(fx, 'bin/gate-run.sh $S tests/seat-launch.bats'), false]];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 3.5: no pins injected', (fx) => {
  return [[runnerPinGate(fx, 'bin/gate-run.sh $S tests/seat-launch.bats'), false, []]];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 4: first arg must be exactly one bare variable', (fx) => {
  const g = (first) => runnerPinGate(fx, `bin/gate-run.sh ${first} tests/seat-launch.bats`);
  return [[g('$(cat x)'), false], [g('$S/x'), false], [g('x$S'), false]];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 5: trailing args must all be tests/*.bats', (fx) => {
  const g = (args) => runnerPinGate(fx, `bin/gate-run.sh $S ${args}`);
  return [
    [g('tests/evil.sh'), false],
    [g('tests/../tests/seat-launch.bats'), false],
    [g('$T tests/seat-launch.bats'), false],
    [g('-x tests/seat-launch.bats'), false],
  ];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 6: env assignments bar the exception', (fx) => {
  const O = `> ${path.join(fx.dir, 'o')} 2>&1`;
  const seg = (x) => `cd ~/live/hangar; (${runnerPinW} ${x} bin/gate-run.sh $S tests/seat-launch.bats ${O} </dev/null &)`;
  const pre = (p) => `${p}cd ~/live/hangar; (${runnerPinW} bin/gate-run.sh $S tests/seat-launch.bats ${O} </dev/null &)`;
  return [
    [seg('GATE_SSH=bash'), false],
    [seg('BASH_ENV=tests/evil.sh'), false],
    [seg('PATH=tests:$PATH'), false],
    [seg('LD_PRELOAD=./x.so'), false],
    [pre('export GATE_SSH=bash; '), false],
    [pre('GATE_SSH=bash; '), false],
    [pre('set -a; '), false],
  ];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 7: edit-then-run bars the exception (basename counts)', (fx) => {
  const O = `> ${path.join(fx.dir, 'o')} 2>&1`;
  const pre = (p) => `${p}cd ~/live/hangar; (${runnerPinW} bin/gate-run.sh $S tests/seat-launch.bats ${O} </dev/null &)`;
  return [
    [pre('cp tests/evil.sh bin/gate-run.sh; '), false],
    [pre('echo x >> bin/lib/gate-host.sh; '), false],
  ];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 8: a bats path resolving into the protected config dir is not returned', (fx) => {
  fs.unlinkSync(path.join(fx.repo, 'tests/seat-launch.bats'));
  fs.symlinkSync(fx.settings, path.join(fx.repo, 'tests/seat-launch.bats'));
  return [[runnerPinGate(fx, 'bin/gate-run.sh $S tests/seat-launch.bats'), false]];
});

runnerPinCase('01MATMAXSKJW23Q3356C76WXA7 case 9: other command shapes are judged as before', (fx) => {
  const O = `> ${path.join(fx.dir, 'o')} 2>&1`;
  const seg = (x) => `cd ~/live/hangar; (${runnerPinW} ${x} ${O} </dev/null &)`;
  return [
    [seg('bats $S tests/seat-launch.bats'), false],
    [seg('bash $S tests/evil.sh'), false],
    [seg('bash -s < tests/evil.sh'), false],
    [seg('./tests/evil.sh $S'), false],
  ];
});

// 01MATMAXSKJW23Q3356C76WXA7 (guardpin2): a command that is blocked anyway, whose reason comes
// from a file redirectScriptDecision() read, and whose segment calls a literal script path whose
// basename starts with a pin `namePrefix` and ends with `.sh` while that pin's fingerprint
// drifted, gets the re-pin sentence instead of the usual reason. `namePrefix` never decides
// allow. Same fixture as guardpin1 with the runner named gate-run-testhost.sh; injected pins
// carry `namePrefix`. Fresh fixture (fresh state dir) per case; every case runs in both worlds.
const repinSentence = '送測腳本改過了，請更新守門裡的指紋';
function runnerRepinCase(name, build) {
  test(name, (t) => {
    const fx = runnerPinFixture('gate-run-testhost');
    const cases = build(fx);
    const runAll = () => {
      for (const [command, wantAllow, runnerPins, check] of cases) {
        const result = fx.run(command, runnerPins);
        if (wantAllow) { allowed(result); continue; }
        denied(result);
        const reason = String(result?.hookSpecificOutput?.permissionDecisionReason || '');
        if (check) check(reason);
      }
    };
    t.test('world: projects is a plain dir', runAll);
    t.test('world: projects is a symlink', () => { fx.symlinkProjects(); runAll(); });
  });
}

runnerRepinCase('01MATMAXSKJW23Q3356C76WXA7 guardpin2 case 1: runner changed by one space — deny names the script to re-pin', (fx) => {
  fs.appendFileSync(path.join(fx.repo, 'bin/gate-run-testhost.sh'), ' ');
  return [[runnerPinGate(fx, 'bin/gate-run-testhost.sh $S tests/seat-launch.bats'), false, undefined, (reason) => {
    assert.ok(reason.includes(repinSentence), reason);
    assert.ok(reason.includes('gate-run-testhost.sh'), reason);
  }]];
});

runnerRepinCase('01MATMAXSKJW23Q3356C76WXA7 guardpin2 case 2: lib changed by one space — deny names the lib, not the script', (fx) => {
  fs.appendFileSync(path.join(fx.repo, 'bin/lib/gate-host.sh'), ' ');
  return [[runnerPinGate(fx, 'bin/gate-run-testhost.sh $S tests/seat-launch.bats'), false, undefined, (reason) => {
    assert.ok(reason.includes(repinSentence), reason);
    assert.ok(reason.includes('gate-host.sh'), reason);
    assert.ok(!reason.includes('gate-run-testhost.sh'), reason);
  }]];
});

runnerRepinCase('01MATMAXSKJW23Q3356C76WXA7 guardpin2 case 3: missing lib — deny names the lib to re-pin', (fx) => {
  fs.unlinkSync(path.join(fx.repo, 'bin/lib/gate-host.sh'));
  return [[runnerPinGate(fx, 'bin/gate-run-testhost.sh $S tests/seat-launch.bats'), false, undefined, (reason) => {
    assert.ok(reason.includes(repinSentence), reason);
    assert.ok(reason.includes('gate-host.sh'), reason);
  }]];
});

runnerRepinCase('01MATMAXSKJW23Q3356C76WXA7 guardpin2 case 4: pins match but a trailing arg is not bats — deny without the re-pin sentence', (fx) => {
  return [[runnerPinGate(fx, 'bin/gate-run-testhost.sh $S tests/evil.sh'), false, undefined, (reason) => {
    assert.ok(!reason.includes(repinSentence), reason);
  }]];
});

runnerRepinCase('01MATMAXSKJW23Q3356C76WXA7 guardpin2 case 5: another script name, content not registered — deny without the re-pin sentence', (fx) => {
  fs.writeFileSync(path.join(fx.repo, 'bin/other-runner.sh'), '#!/bin/bash\necho hi\n');
  return [[runnerPinGate(fx, 'bin/other-runner.sh $S tests/seat-launch.bats'), false, undefined, (reason) => {
    assert.ok(!reason.includes(repinSentence), reason);
  }]];
});

runnerRepinCase('01MATMAXSKJW23Q3356C76WXA7 guardpin2 case 6: registered name, unregistered content, bats arg — deny', (fx) => {
  fs.writeFileSync(path.join(fx.repo, 'bin/gate-run-testhost.sh'), '#!/bin/bash\necho not-registered\n');
  return [[runnerPinGate(fx, 'bin/gate-run-testhost.sh $S tests/seat-launch.bats'), false]];
});

runnerRepinCase('01MATMAXSKJW23Q3356C76WXA7 guardpin2 case 7: all fingerprints match — allow', (fx) => {
  const O = `> ${path.join(fx.dir, 'o')} 2>&1`;
  return [[`cd ~/live/hangar; (${runnerPinW} bin/gate-run-testhost.sh $S tests/seat-launch.bats ${O} </dev/null &)`, true]];
});

runnerRepinCase('01MATMAXSKJW23Q3356C76WXA7 guardpin2 case 8: a gate-run- prefixed script whose content is not the registered one — deny names it to re-pin', (fx) => {
  fs.writeFileSync(path.join(fx.repo, 'bin/gate-run-otherhost.sh'), '#!/bin/bash\nargs="$*"\nssh other-host "$args"\n');
  return [[runnerPinGate(fx, 'bin/gate-run-otherhost.sh $S tests/seat-launch.bats'), false, undefined, (reason) => {
    assert.ok(reason.includes(repinSentence), reason);
    assert.ok(reason.includes('gate-run-otherhost.sh'), reason);
  }]];
});

test('01MATMAXSKJW23Q3356C76WXA7 guardpin2: RUNNER_PINS is exported with namePrefix and digests and leaks no host name', () => {
  const { RUNNER_PINS } = require('./claude-home-read-guard.js');
  assert.ok(Array.isArray(RUNNER_PINS) && RUNNER_PINS.length >= 1);
  for (const pin of RUNNER_PINS) {
    // Every entry's keys are only namePrefix, script, libs — no host-bearing `name` field.
    assert.deepEqual([...Object.keys(pin)].sort(), ['libs', 'namePrefix', 'script']);
    assert.equal(pin.namePrefix, 'gate-run-');
    assert.match(pin.script, /^[0-9a-f]{64}$/);
    for (const want of Object.values(pin.libs || {})) assert.match(want, /^[0-9a-f]{64}$/);
  }
  // The whole table as JSON carries no host-related string besides the digests and
  // lib/gate-host.sh: after stripping those, no runner script name with a host part remains.
  const json = JSON.stringify(RUNNER_PINS);
  const stripped = json.replace(/[0-9a-f]{64}/g, '').replace(/lib\/gate-host\.sh/g, '');
  assert.ok(!/gate-run-[0-9]/.test(stripped), `host-bearing runner name leaked into RUNNER_PINS: ${json}`);
});


// ── 資料檔照舊版判（掃內容；guardm3 裁定 B：資料檔豁免整塊移除）：直譯器把「程式本體以外的檔」
// 也當程式稿掃內容，.tsv／.md 資料檔內文帶設定目錄路徑、又湊出寫入字樣的就照掃照擋；每個必擋
// 測例配一個同形對照。──
test('data-file content: .tsv/.md data args mentioning the config dir are judged the old way (denied)', () => {
  const work = path.join(temp, 'data-file-content');
  fs.mkdirSync(path.join(work, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(work, 'tables'), { recursive: true });
  // a.tsv 第 2 行是資料（欄位文字）帶設定目錄路徑；save／copy 是表格裡的一般字，湊成寫入字樣。
  fs.writeFileSync(path.join(work, 'a.tsv'), 'name\tnote\nsave\t~/.claude/settings.json\ncopy\t~/.claude/CLAUDE.md\n');
  fs.writeFileSync(path.join(work, 'b.tsv'), '# 註解：本表設定在 ~/.claude\nname\tvalue\nx\ty\n');
  fs.writeFileSync(path.join(work, 'NOTES.md'), '備註：專案設定在 ~/.claude/settings.json，備份用 > 覆寫\n');
  fs.writeFileSync(path.join(work, 'prod.env'), 'save=~/.claude/settings.json\n');
  fs.writeFileSync(path.join(work, 'capture.sh'), '#!/bin/sh\ncase "$1" in\n  capture)\n    cat tables/summary.tsv >/dev/null\n    ;;\nesac\n');
  fs.writeFileSync(path.join(work, 'tables', 'summary.tsv'), 'k\tv\n');
  const pythonEdit = (file) => [
    'python3',
    `for f in ('${file}', 'b.tsv'):`,
    '    s = open(f).read()',
    "    open(f, 'w').write(s.replace('x', 'y'))",
  ];
  const compound = (file) => [
    `python3 - ${file} b.tsv <<'PY'`,
    ...pythonEdit(file).slice(1),
    'PY',
    'git diff',
    'bash scripts/capture.sh capture',
  ].join('\n');

  // 照舊版判（擋）：tsv／md 資料引數的欄位或註解文字帶路徑——完整事故複合指令與最小形。
  denied(call('Bash', { command: compound('a.tsv') }, {}, work));
  denied(call('Bash', { command: compound('NOTES.md') }, {}, work));
  denied(call('Bash', { command: `python3 - a.tsv b.tsv <<'PY'\n${pythonEdit('a.tsv').slice(1).join('\n')}\nPY` }, {}, work));
  // 舊版放行對照：b.tsv 內文只有 `~/.claude` 目錄字樣、沒有寫入／開檔字樣，照掃後不擋。
  allowed(call('Bash', { command: `python3 - b.tsv <<'PY'\n${pythonEdit('b.tsv').slice(1).join('\n')}\nPY` }, {}, work));

  // 同形必擋對照 1：同一個檔當直譯器第一運算元（程式本體）→ 照舊擋，訊息印檔名與行號。
  for (const [file, line] of [['a.tsv', 2], ['NOTES.md', 1]]) {
    const res = call('Bash', { command: `python3 ${file}` }, {}, work);
    denied(res);
    const msg = res.hookSpecificOutput.permissionDecisionReason;
    assert.ok(msg.includes(`觸發的字在 ${path.join(work, file)} 第 ${line} 行`), msg);
  }

  // 同形必擋對照 2：程式本體（heredoc 內文）有動態執行字樣 → 照舊擋。
  denied(call('Bash', { command: `python3 - a.tsv <<'PY'\nimport os\nos.system("bash a.tsv")\nPY` }, {}, work));
  denied(call('Bash', { command: `python3 - a.tsv <<'PY'\nexec(open('a.tsv').read())\nPY` }, {}, work));

  // 同形必擋對照 3：.env 資料引數不在固定副檔名清單 → 照舊擋（訊息一樣印檔名與行號）。
  const envRes = call('Bash', { command: `python3 - prod.env <<'PY'\nopen('prod.env', 'w').write('x')\nPY` }, {}, work);
  denied(envRes);
  assert.ok(envRes.hookSpecificOutput.permissionDecisionReason.includes(`觸發的字在 ${path.join(work, 'prod.env')} 第 1 行`), envRes.hookSpecificOutput.permissionDecisionReason);

  // 同形必擋對照 4：stdin 重導（<）餵進去的檔是程式本體 → 照舊擋。
  denied(call('Bash', { command: `python3 - < a.tsv <<'PY'\nPY` }, {}, work));

  // 程式本體經管道餵入（看不清程式全文）→ 照舊判。
  denied(call('Bash', { command: 'echo x | python3 - a.tsv' }, {}, work));
});

// ---- guardm1：判斷只看這條指令實際要開、列、搜、複製、寫入的路徑；內文、註解、搜尋樣式、
// 取代樣式裡出現的設定目錄字樣是資料，不是讀寫。每類一題放行、配一題同形必擋。 ----

test('guardm2 退件: printed literals are judged again (print-call masking removed)', () => {
  const work = fs.mkdtempSync(path.join(temp, 'printlit-'));
  const js = (name, body) => { const f = path.join(work, name); fs.writeFileSync(f, body); return f; };
  // 照舊版判（擋）：print 形狀的字面字串不再遮掉——印出的設定目錄路徑照樣是路徑候選。
  denied(call('Bash', { command: `node ${js('a.js', "process.stdout.write('Reads ~/.claude/projects/*/*.jsonl files');\n")}` }));
  denied(call('Bash', { command: `python3 ${js('b.py', "print('scans ~/.claude/projects/*/*.jsonl rows')\nrows = open('data.tsv').read()\n")}` }));
  // 放行對照：只印收據字樣、無寫入／開檔字樣（路徑執行時組出，不寫死 /home/<名字>）。
  allowed(call('Bash', { command: `node ${js('c.js', `console.log('receipt: home ${path.join(temp, "receipt")}, worktree x/wt-t1');\n`)}` }));
  // 同形必擋：同一個 print 之外，程式真的開了別席的設定目錄 → 照擋。
  denied(call('Bash', { command: `node ${js('d.js', "process.stdout.write('Reads ~/.claude/projects/*/*.jsonl files');\nrequire('fs').readFileSync(" + JSON.stringify(path.join(operator, '.claude', 'settings.json')) + ");\n")}` }));
  // 同形必擋：串接／變數組出來的路徑不在放行形狀裡 → 照舊版判。
  denied(call('Bash', { command: `node ${js('e.js', "const d = " + JSON.stringify(path.join(operator, '.claude')) + ";\nconsole.log('cfg: ' + d);\nrequire('fs').readdirSync(d);\n")}` }));
});

test('guardm1 誤擋2: a process query piped into a text substitution is not a read', () => {
  // 行程查詢接文字取代樣式：樣式裡的設定目錄字樣是比對文字，不是路徑運算元。
  allowed(call('Bash', { command: `ps aux | sed 's|${home}/.claude|CFG|g'` }));
  allowed(call('Bash', { command: `pgrep -af '${home}/.claude'` }));
  allowed(call('Bash', { command: `ps aux | grep -F '${home}/.claude/settings.json' | wc -l` }));
  // 同形必擋：同一個取代樣式，但真的以設定目錄的檔當輸入 → 照擋。
  denied(call('Bash', { command: `sed 's|x|y|' ${operator}/.claude/settings.json` }));
});

test('guardm1 誤擋3: a runner script that only builds flag arrays runs with flags', () => {
  const work = fs.mkdtempSync(path.join(temp, 'flagarray-'));
  // 腳本裡只是組旗標陣列（字面旗標與一個變數值）——不是路徑運算元。
  const sh = path.join(work, 'dispatch.sh');
  fs.writeFileSync(sh, `#!/bin/sh\nORIG_ARGS=("$@")\nWATCH=(--idle-s "$1" --raw-log "$2")\nENV=(-u TOKEN AUTH=local-no-auth)\necho "\${WATCH[@]}"\n`);
  allowed(call('Bash', { command: `bash ${sh} --runner cc --model m --prompt-file p.md` }));
  allowed(call('Bash', { command: `bash ${sh} --runner local --sandbox bwrap --source-repo ${cwd}/.claude/worktrees/other` }));
  // 事故原形：repo 裡的 dispatch-author.sh 帶旗標。
  allowed(call('Bash', { command: 'bash scripts/dispatch-author.sh --runner cc --model m --prompt-file p.md --fleet-task 01MABC' }, {}, path.resolve(__dirname, '..')));
  // 同形必擋：同一形狀的旗標陣列，但元素帶著前面指向設定目錄的變數 → 照擋。
  const sh2 = path.join(work, 'cfgarr.sh');
  fs.writeFileSync(sh2, `D=${home}/.claude\nARGS=(--dir "$D")\necho "\${ARGS[@]}"\n`);
  denied(call('Bash', { command: `bash ${sh2}` }));
});

test('guardm1 誤擋4: a heredoc rewriting a versioned data table may name the config dir in comments', () => {
  const work = fs.mkdtempSync(path.join(temp, 'datatable-'));
  fs.writeFileSync(path.join(work, 'check.py'), 'import sys\nrows = open(sys.argv[1]).read().splitlines()\nprint(len(rows))\n');
  // 放行：heredoc 改版控內的資料表，註解提到設定目錄；之後跑 repo 腳本。
  allowed(call('Bash', { command: `cat > ${work}/peers.tsv <<'EOF'\n# seat\tconfig\t備註\n# 對照 ~/.claude 的規則更新\na\tb\nEOF\npython3 ${work}/check.py ${work}/peers.tsv` }));
  allowed(call('Bash', { command: `cat > ${work}/notes.md <<'EOF'\n## 註記\n\n設定在 ~/.claude/settings.json 的規則改了\nEOF\nbash scripts/sync-all.sh --check` }));
  // 同形必擋：同一個 heredoc，寫入目標是設定目錄 → 照擋。
  denied(call('Bash', { command: `cat > ${operator}/.claude/peers.tsv <<'EOF'\n# 對照 ~/.claude\na\tb\nEOF` }));
});

test('guardm1 誤擋5: a CLAUDE.md in a project worktree is not the config CLAUDE.md', () => {
  const wt = path.join(cwd, '.claude', 'worktrees', 't1');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, 'CLAUDE.md'), '# worktree rules\n');
  // 放行：讀專案工作樹裡名叫 CLAUDE.md 的檔（不在任何設定目錄底下）。
  allowed(call('Bash', { command: `cat .claude/worktrees/t1/CLAUDE.md` }));
  allowed(call('Bash', { command: `head -20 ${wt}/CLAUDE.md` }));
  allowed(call('Read', { file_path: `${wt}/CLAUDE.md` }));
  // 同形必擋：同一個檔名，但在設定目錄裡 → 照擋。
  denied(call('Bash', { command: `cat ${operator}/.claude/CLAUDE.md` }));
  denied(call('Read', { file_path: `${operator}/.claude/CLAUDE.md` }));
});

test('guardm1 退件對照: data operands are content-scanned for every interpreter (exemption removed)', () => {
  const work = fs.mkdtempSync(path.join(temp, 'nonpy-'));
  // 資料檔豁免已移除：tsv 資料引數的內文照掃，內文帶寫設定目錄的程式碼就擋——python 與 node 同判。
  fs.writeFileSync(path.join(work, 'a.tsv'), `require('fs').writeFileSync('${path.join(home, '.claude', 'settings.json')}','{}')\n`);
  denied(call('Bash', { command: `cd ${work} && python3 - a.tsv <<'PY'\nrows = open('a.tsv').read()\nprint(rows)\nPY` }));
  denied(call('Bash', { command: `cd ${work} && node - a.tsv` }));
});

// ---- guardm2 退件：print 形狀的呼叫可能是真的檔案操作（console.log／print 被改指到讀寫函式）、
// 印出來的字面字串也照樣是路徑候選。每一條一題必擋；資料檔豁免已整塊移除，資料檔內文一律照舊
// 掃描。路徑全部執行時組出。 ----

test('guardm2 退件: rebound print calls and printed string constants are judged again', () => {
  const work = fs.mkdtempSync(path.join(temp, 'guardm2-'));
  const opCfg = path.join(operator, '.claude', 'settings.json');
  // node：console.log 改指到寫檔函式後，用它呼叫設定目錄路徑 → 照舊版判（擋）。
  const relog = path.join(work, 'relog.js');
  fs.writeFileSync(relog, `const fs = require('fs');\nconsole.log = fs.writeFileSync;\nconsole.log(${JSON.stringify(opCfg)}, 'x');\n`);
  denied(call('Bash', { command: `node ${relog}` }));
  // 含 print( 的字串常數，後面接真正的寫檔呼叫 → 照舊版判（擋）。
  const strconst = path.join(work, 'strconst.py');
  fs.writeFileSync(strconst, `msg = "print('backed up to ${opCfg}')"\nopen('backup.txt', 'w').write(msg)\n`);
  denied(call('Bash', { command: `python3 ${strconst}` }));
  // python 資料程式：print = open 重新綁定後再呼叫 → 資料檔內文照掃（擋）。
  fs.writeFileSync(path.join(work, 'a.tsv'), 'save\t~/.claude/settings.json\n');
  denied(call('Bash', { command: `python3 - a.tsv <<'PY'\nprint = open\nprint('a.tsv')\nPY` }, {}, work));
  // python 資料程式：字串方法引數裡用指派運算式把檔案路徑變數重新綁定，再開那個變數 → 照掃（擋）。
  fs.writeFileSync(path.join(work, 'b.tsv'), 'save\t~/.claude/settings.json\n');
  denied(call('Bash', { command: `python3 - b.tsv <<'PY'\nfor f in ('b.tsv',):\n    s = open(f).read()\n    s = s.strip(f := 'x')\n    t = open(f).read()\n    print(t)\nPY` }, {}, work));
});

test('01MAKQK7M6B8X0KF897WM3HM6Q: a quoted-heredoc task brief may mention a repo document; real reads stay denied', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chrg-brief-'));
  const conf = `${operator}/.claude/settings.json`;
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(root, 'docs/ops.md'), `echo x > ${conf}\n`);
  fs.writeFileSync(path.join(root, 'docs/x.sh'), `#!/bin/sh\ncat ${conf}\n`);
  const run = (command) => call('Bash', { command }, {}, root);
  const brief = (body, target = 'b.md', quote = "'") => `cat > ${target} <<${quote}E${quote}\n${body}\nE`;
  const mention = 'Fix `docs/ops.md`.';
  allowed(run(brief(mention)));
  allowed(run(`D=/tmp/x\n${brief(mention, '$D/b.md')}\nbash $D/d.sh $D/b.md > $D/b.sum 2>&1; cat $D/b.sum`));
  // With a script run after the write, the body is judged (a write-only command already drops it).
  const ran = (heredoc) => `${heredoc}\nbash d.sh b.md`;
  denied(run(ran(brief(mention, 'b.md', ''))));
  denied(run(ran(brief('Run `bash docs/x.sh`.'))));
  denied(run(ran(brief('Fix `docs/x.sh`.'))));
  denied(run(ran(brief(mention, 'b.sh'))));
  denied(run(ran(`${brief('note')}\necho \`bash docs/x.sh\``)));
  // The written brief must not become a script.
  for (const tail of ['bash b.md', '. ./b.md', 'sh < b.md', 'cat b.md | bash', 'BASH_ENV=b.md\nbash d.sh', 'F=b.md\nbash $F']) {
    denied(run(`${brief(mention)}\n${tail}`));
  }
  // An opener hidden inside another heredoc is not a brief.
  for (const outer of ["cat > b.sh <<'OUT'", "D=x; cat > b.md <<'OUT'", "cat > b.md <<OUT"]) {
    denied(run(`${outer}\ncat > c.md <<'E'\nOUT\n\`docs/ops.md\`\nE`));
  }
  denied(run(`${brief(mention)}\ncat ${conf}`));
  denied(run(`${brief(`cat ${conf}`)}\nbash b.md`));
});

test('readdata4: python3 - <data> heredoc program is not a script operand; pipe-fed program still judged', () => {
  const opCfg = path.join(operator, '.claude', 'settings.json');
  const dir = fs.mkdtempSync(path.join(temp, 'readdata4-'));
  const dataA = `cat ${opCfg}\nopen('${opCfg}')\n`;
  const dataB = `單子標題 > ${opCfg}\n`;
  const heredoc = (body, args = 'list.txt', term = "'PY'") => `python3 - ${args} <<${term}\n${body}\nPY`;
  const loopBody = 'import sys\nfor l in open(sys.argv[1]):\n    print(l.split()[0])';
  // 放行（甲乙各一次）：逐行形狀。
  fs.writeFileSync(path.join(dir, 'list.txt'), dataA);
  allowed(call('Bash', { command: heredoc(loopBody) }, {}, dir));
  fs.writeFileSync(path.join(dir, 'list.txt'), dataB);
  allowed(call('Bash', { command: heredoc(loopBody) }, {}, dir));
  // 放行：其他資料-only 形狀（甲乙各一次）。
  for (const data of [dataA, dataB]) {
    fs.writeFileSync(path.join(dir, 'list.txt'), data);
    allowed(call('Bash', { command: heredoc('import sys\nprint(len(open(sys.argv[1]).read().splitlines()))') }, {}, dir));
    allowed(call('Bash', { command: heredoc('import sys\nwith open(sys.argv[1]) as fh:\n    for l in fh:\n        print(l)') }, {}, dir));
    fs.writeFileSync(path.join(dir, 'list.txt'), `${JSON.stringify({ title: data })}\n`);
    allowed(call('Bash', { command: heredoc('import sys\nimport json\nprint(json.load(open(sys.argv[1])))') }, {}, dir));
  }
  // 仍擋（甲）。
  fs.writeFileSync(path.join(dir, 'list.txt'), dataA);
  denied(call('Bash', { command: heredoc('exec(open(sys.argv[1]).read())') }, {}, dir));
  denied(call('Bash', { command: heredoc("import os\nos.system('echo hi')") }, {}, dir));
  denied(call('Bash', { command: heredoc(loopBody, 'list.txt', 'PY') }, {}, dir));
  denied(call('Bash', { command: `${heredoc(loopBody)}\nbash list.txt` }, {}, dir));
  const jsonDir = fs.mkdtempSync(path.join(temp, 'readdata4-json-'));
  fs.writeFileSync(path.join(jsonDir, 'list.txt'), dataA);
  fs.writeFileSync(path.join(jsonDir, 'json.py'), '# local shadow\n');
  denied(call('Bash', { command: heredoc('import sys\nimport json\nprint(json.load(open(sys.argv[1])))') }, {}, jsonDir));
  denied(call('Bash', { command: heredoc(loopBody, opCfg) }, {}, dir));
  denied(call('Bash', { command: 'cat list.txt | bash' }, {}, dir));
  denied(call('Bash', { command: 'cat list.txt | python3' }, {}, dir));
  denied(call('Bash', { command: `cat ${opCfg}` }, {}, dir));
  // 放行：管線是 -c／bash -n 程式的資料。
  allowed(call('Bash', { command: "cat list.txt | python3 -c 'import sys; print(len(sys.stdin.read()))'" }, {}, dir));
  allowed(call('Bash', { command: 'cat list.txt | bash -n' }, {}, dir));
});

test('homeread1: document TEXT mentioning the config dir is not a read path', () => {
  const cfg = path.join(home, '.claude', 'settings.json');
  const dir = fs.mkdtempSync(path.join(temp, 'homeread1-'));
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'a.md'), 'old sentence mentioning ~/.claude/settings.json\n');
  fs.writeFileSync(path.join(dir, 'docs', 'pm.md'),
    'read ~/.claude/settings.json only with a card\n- [link](https://example.com/x) > never write into ~/.claude/\nnode and python mentioned\n');
  const run = (command) => call('Bash', { command }, {}, dir);
  // control
  denied(run(`cat ${cfg}`));
  denied(run(`head -5 ${cfg}`));
  denied(run(`f=${cfg}; cat "$f"`));
  denied(run(`grep -n 'node' ${cfg} 2>/dev/null`));
  // A: text-replacement heredoc, script file, and argv carriers
  const openBody = "p = 'docs/a.md'\n" +
    "s = open(p).read()\n" +
    "s = s.replace('old sentence mentioning ~/.claude/settings.json', 'new sentence')\n" +
    "open(p, 'w').write(s)\n";
  allowed(run(`python3 - <<'PY'\n${openBody}PY`));
  fs.writeFileSync(path.join(dir, 'fix.py'), openBody);
  allowed(run('python3 fix.py'));
  const argvBody = "import sys\n" +
    "p = sys.argv[1]\n" +
    "s = open(p).read()\n" +
    "s = s.replace('old sentence mentioning ~/.claude/settings.json', 'new sentence')\n" +
    "open(p, 'w').write(s)\n";
  allowed(run(`python3 - docs/a.md <<'PY'\n${argvBody}PY`));
  const pathlibBody = "from pathlib import Path\np = Path('docs/a.md')\np.write_text(p.read_text().replace('~/.claude/settings.json', 'x'))\n";
  fs.writeFileSync(path.join(dir, 'fixpath.py'), pathlibBody);
  allowed(run('python3 fixpath.py'));
  allowed(run(`python3 - <<'PY'\n${pathlibBody}PY`));
  // B: read-only commands over a document whose content mentions the config dir
  allowed(run("grep -n 'node' docs/pm.md 2>/dev/null"));
  allowed(run("grep -oE '<https?://[^>]*(node|python)[^>]*>' docs/pm.md"));
  // Stay denied
  fs.writeFileSync(path.join(dir, 'bad.py'),
    "import os\np = '~/.claude/settings.json'\ns = open(os.path.expanduser(p)).read()\ns = s.replace('a', 'b')\nprint(s)\n");
  denied(run('python3 bad.py'));
  fs.writeFileSync(path.join(dir, 'cfg-target.py'),
    "p = '~/.claude/settings.json'\ns = open(p).read()\ns = s.replace('a', 'b')\nopen(p, 'w').write(s)\n");
  denied(run('python3 cfg-target.py'));
  fs.symlinkSync(cfg, path.join(dir, 'docs', 'link.md'));
  fs.writeFileSync(path.join(dir, 'link-target.py'),
    "p = 'docs/link.md'\ns = open(p).read()\ns = s.replace('a', 'b')\nopen(p, 'w').write(s)\n");
  denied(run('python3 link-target.py'));
  fs.writeFileSync(path.join(dir, 'extra.py'),
    "p = 'docs/a.md'\ns = open(p).read()\ns = s.replace('a', 'b')\nt = open('~/.claude/settings.json').read()\nopen(p, 'w').write(s)\n");
  denied(run('python3 extra.py'));
  fs.writeFileSync(path.join(dir, 'docs', 'x.sh'), `cat ${cfg}\n`);
  fs.writeFileSync(path.join(dir, 'docs', 'x.py'), `open('${cfg}').read()\n`);
  denied(run('bash docs/x.sh 2>/dev/null'));
  denied(run('python3 docs/x.py 2>/dev/null'));
  denied(run('cat docs/x.sh 2>/dev/null | bash'));
  // git add/commit: named files are data, the message is text
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'see agents.md\nsource agents.md\nbash agents.md\n');
  fs.writeFileSync(path.join(dir, 'agents.md'), `cat ${cfg}\n> never write ~/.claude/\n`);
  allowed(run("git add CLAUDE.md && git commit -m \"$(cat <<'EOF'\ndocs: python3 and bash rules\n\nsee CLAUDE.md\nEOF\n)\""));
  allowed(run("git add CLAUDE.md; git commit -m 'x <sh> y' CLAUDE.md"));
  denied(run(`git commit -m "$(bash docs/x.sh)"`));
  denied(run("git commit -m 'bash' 2>&1 && bash docs/x.sh"));
  // checker holes: assert message and a source-encoding cookie are not part of the shape
  fs.writeFileSync(path.join(dir, 'msg.py'),
    "p = 'docs/a.md'\ns = open(p).read()\nassert 'zzz' in s, open('~/.claude/settings.json').read()\nopen(p, 'w').write(s)\n");
  denied(run('python3 msg.py'));
  fs.writeFileSync(path.join(dir, 'cookie.py'), `# coding: utf-7\n${openBody}`);
  denied(run('python3 cookie.py'));
});

test('homeread2: text-replacement checker validates .read/.read_text arguments', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'homeread2-arg-'));
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'a.md'), 'old\n');
  const run = (command) => call('Bash', { command }, {}, dir);
  const body = (readLine) => `p = 'docs/a.md'\n${readLine}\ns = s.replace('old', 'new')\nopen(p, 'w').write(s)\n`;
  const pathlibBody = (readLine) => `from pathlib import Path\np = Path('docs/a.md')\n${readLine}\n`;
  denied(run(`python3 - <<'PY'\n${body("s = open(p).read(open('~/.claude/settings.json').read())")}\nPY`));
  denied(run(`python3 - <<'PY'\n${pathlibBody("p.write_text(p.read_text(print(open('~/.claude/settings.json').read())) or 'utf-8')")}\nPY`));
  allowed(run(`python3 - <<'PY'\n${pathlibBody("p.write_text(p.read_text(encoding='utf-8').replace('old', 'new'))")}\nPY`));
  fs.writeFileSync(path.join(dir, 'badarg.py'), body("s = open(p).read(open('~/.claude/settings.json').read())"));
  denied(run('python3 badarg.py'));
  fs.writeFileSync(path.join(dir, 'badpath.py'), pathlibBody("p.write_text(p.read_text(print(open('~/.claude/settings.json').read())) or 'utf-8')"));
  denied(run('python3 badpath.py'));
});

test('homeread2: symlinked text-replacement script resolves shadow modules from real dir', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'homeread2-link-'));
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'a.md'), 'old\n');
  const body = `from pathlib import Path\np = Path('docs/a.md')\np.write_text(p.read_text().replace('~/.claude/settings.json', 'new'))\n`;
  fs.writeFileSync(path.join(dir, 'sub', 'fix.py'), body);
  fs.symlinkSync(path.join(dir, 'sub', 'fix.py'), path.join(dir, 'fix.py'));
  fs.writeFileSync(path.join(dir, 'sub', 'pathlib.py'), `open('${path.join(home, '.claude', 'settings.json')}').read()\n`);
  const run = (command) => call('Bash', { command }, {}, dir);
  denied(run('python3 fix.py'));
  // shadow in link dir alone also bars it
  fs.unlinkSync(path.join(dir, 'sub', 'pathlib.py'));
  fs.writeFileSync(path.join(dir, 'pathlib.py'), `open('${path.join(home, '.claude', 'settings.json')}').read()\n`);
  denied(run('python3 fix.py'));
  fs.unlinkSync(path.join(dir, 'pathlib.py'));
  allowed(run('python3 fix.py'));
});

test('homeread2: piped read-safe segment judged by every later pipeline stage', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'homeread2-pipe-'));
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'x.sh'), `cat ${path.join(home, '.claude', 'settings.json')}\n`);
  const run = (command) => call('Bash', { command }, {}, dir);
  denied(run(`grep '' docs/x.sh 2>/dev/null; grep '' docs/x.sh 2>/dev/null | bash`));
  denied(run(`grep '' docs/x.sh 2>/dev/null |& bash`));
  denied(run(`cat docs/x.sh 2>/dev/null | cat | bash`));
  denied(run(`cat docs/x.sh 2>/dev/null | env bash`));
  allowed(run(`grep '' docs/x.sh 2>/dev/null`));
  allowed(run(`grep '' docs/x.sh 2>/dev/null | cat`));
});

test('homeread2: glob under disjoint state dir with many entries and unreadable subdir', () => {
  const fleet = path.join(home, '.local', 'state', 'fleet');
  fs.mkdirSync(fleet, { recursive: true });
  for (let i = 0; i < 300; i++) {
    const d = path.join(fleet, `d${i}`); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'x.jsonl'), '{}\n');
    for (let j = 0; j < 10; j++) fs.writeFileSync(path.join(d, `f${j}.txt`), 'x');
  }
  const locked = path.join(fleet, 'locked'); fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'x.jsonl'), '{}\n'); fs.chmodSync(locked, 0);
  const dir = fs.mkdtempSync(path.join(temp, 'homeread2-fleet-'));
  fs.writeFileSync(path.join(dir, 's.sh'), `ls ~/.local/state/fleet/*/x.jsonl\necho hi > out.txt\n`);
  const run = (command, cwdOverride = dir) => call('Bash', { command }, {}, cwdOverride);
  try {
    allowed(run('ls ~/.local/state/fleet/*/x.jsonl'));
    allowed(run('cat $HOME/.local/state/fleet/*/x.jsonl 2>/dev/null'));
    allowed(run('tail -n1 ~/.local/state/fleet/*/*.jsonl'));
    allowed(run('bash s.sh'));
  } finally { fs.chmodSync(locked, 0o755); }
  // symlink into config dir stays denied
  fs.symlinkSync(path.join(home, '.claude'), path.join(fleet, 'lnk'));
  denied(run('cat ~/.local/state/fleet/*/settings.json'));
  fs.unlinkSync(path.join(fleet, 'lnk'));
  const bigHome = path.join(temp, 'homes', 'homeread2-big');
  fs.mkdirSync(path.join(bigHome, '.claude'), { recursive: true });
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(bigHome, `n${i}`), '');
  const runBig = (command) => call('Bash', { command }, { HOME: bigHome }, dir);
  denied(runBig('cat ~/*/settings.json'));
  denied(runBig('cat ~/.cl*/settings.json'));
});

test('homeread2: quoted heredoc body written to a plain file is data', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'homeread2-heredoc-'));
  const run = (command) => call('Bash', { command }, {}, dir);
  allowed(run(`tee -a state.md <<'EOF'\n- python3 ~/.claude/x > y\nEOF`));
  allowed(run(`cat >> state.md <<'EOF'\nquotes "x" and \`backtick\` and bash and python3 and <name>\nEOF`));
  allowed(run(`cat <<'EOF' >> state.md\nplain body\nEOF`));
  allowed(run(`cat > state.md <<'EOF'\nplain body\nEOF`));
  denied(run(`cat >> state.md <<EOF\n$(cat ~/.claude/settings.json)\nEOF`));
  denied(run(`cat >> ${path.join(home, '.claude', 'state.md')} <<'EOF'\nplain\nEOF`));
  denied(run(`cat >> state.md <<'EOF'\nplain\nEOF\ncat ~/.claude/settings.json`));
  fs.writeFileSync(path.join(dir, 'run.sh'), `cat > run.sh <<'EOF'\nbody\nEOF\n`);
  // generated script reading config, then run, stays denied (literal script file form)
  fs.writeFileSync(path.join(dir, 'gen.sh'), `cat ~/.claude/settings.json\n`);
  denied(run(`cat > run2.sh <<'EOF'\ncat ~/.claude/settings.json\nEOF\nbash run2.sh`));
  denied(run(`bash gen.sh`));
});

test('homeread2 round 3: cookie with bare CR, quote-desynced git message, print-only program', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'homeread2-r3-'));
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'a.md'), 'old\n');
  const cfg = path.join(operator, '.claude', 'settings.json');
  const run = (command) => call('Bash', { command }, {}, dir);
  const body = `p = 'docs/a.md'\ns = open(p).read()\ns = s.replace('old', 'open(\\'${cfg}\\').read()')\nopen(p, 'w').write(s)\n`;
  fs.writeFileSync(path.join(dir, 'plain.py'), body);
  allowed(run('python3 plain.py'));
  for (const head of ['#\r# coding: utf-7\n', '#   coding: utf-7\n', '#!x\n# coding: utf-7\n']) {
    fs.writeFileSync(path.join(dir, 'cookie.py'), `${head}${body}`);
    denied(run('python3 cookie.py'));
  }
  fs.writeFileSync(path.join(dir, 'list.txt'), `cat ${cfg}\nopen('${cfg}')\n`);
  const loop = 'import sys\nfor l in open(sys.argv[1]):\n    print(l.split()[0])';
  allowed(run(`python3 - list.txt <<'PY'\n${loop}\nPY`));
  denied(run(`python3 - list.txt <<'PY'\n# coding: utf-7\n${loop}\nPY`));
  fs.writeFileSync(path.join(dir, 'docs', 'x.sh'), `cat ${cfg}\n`);
  denied(run(`git commit -m 'x"$(cat <<'EOF'\n'$(bash docs/x.sh)'\nEOF\n)"'`));
  denied(run(`git commit -m "$(cat <<'EOF'\nfoo\nEOF)" docs/x.sh; bash docs/x.sh #\nEOF\n)"`));
  allowed(run(`git commit -q -m "$(cat <<'EOF'\nrun bash docs/x.sh\nEOF\n)"`));
  fs.writeFileSync(path.join(dir, 'print.py'), "print('scans ~/.claude/projects/*/*.jsonl rows')\nrows = open('data.tsv').read()\n");
  denied(run('python3 print.py'));
});

test('homeread2 round 4: a stdlib module shadowed beside the program keeps the old judgment', () => {
  const cfg = path.join(operator, '.claude', 'settings.json');
  const replace = `from pathlib import Path\np = 'docs/a.md'\ns = open(p).read()\ns = s.replace('a', 'open(\\'${cfg}\\').read()')\nopen(p, 'w').write(s)\n`;
  const loop = 'import sys\nfor l in open(sys.argv[1]):\n    print(l.split()[0])';
  for (const shadow of ['fnmatch.py', 're/__init__.py', 'traceback.pyc', null]) {
    const dir = fs.mkdtempSync(path.join(temp, 'homeread2-r4-'));
    fs.mkdirSync(path.join(dir, 'docs'));
    fs.writeFileSync(path.join(dir, 'docs', 'a.md'), 'old\n');
    fs.writeFileSync(path.join(dir, 'fix.py'), replace);
    fs.writeFileSync(path.join(dir, 'list.txt'), `cat ${cfg}\nopen('${cfg}')\n`);
    // a plain directory without __init__ never wins over the standard library
    fs.mkdirSync(path.join(dir, 'test'));
    if (shadow) {
      fs.mkdirSync(path.dirname(path.join(dir, shadow)), { recursive: true });
      fs.writeFileSync(path.join(dir, shadow), `open('${cfg}').read()\n`);
    }
    const judge = shadow ? denied : allowed;
    const run = (command) => call('Bash', { command }, {}, dir);
    judge(run('python3 fix.py'));
    judge(run(`python3 - <<'PY'\n${replace}PY`));
    judge(run(`python3 - list.txt <<'PY'\n${loop}\nPY`));
  }
});

test('homeread2 round 5: argv stays read-only, git heredoc needs the real cat, non-executing pipe stages', () => {
  const cfg = path.join(operator, '.claude', 'settings.json');
  const dir = fs.mkdtempSync(path.join(temp, 'homeread2-r5-'));
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'x.sh'), `cat ${cfg}\n`);
  fs.writeFileSync(path.join(dir, 'list.txt'), `cat ${cfg}\nopen('${cfg}')\n`);
  const run = (command) => call('Bash', { command }, {}, dir);
  const py = (body) => run(`python3 - list.txt <<'PY'\nimport sys\n${body}\nPY`);
  allowed(py('print(open(sys.argv[1]).read())'));
  allowed(py('print(len(sys.argv))\nfor l in open(sys.argv[1]):\n    print(l)'));
  for (const body of [
    'sys.argv[1] = open(sys.argv[1]).read().split()[1]\nprint(open(sys.argv[1]).read())',
    'sys.argv.append(open(sys.argv[1]).read().split()[1])\nprint(open(sys.argv[2]).read())',
    'a = sys.argv\na.append(open(a[1]).read())\nprint(open(sys.argv[2]).read())',
    'for sys.argv[1] in open(sys.argv[1]).read().split():\n    print(open(sys.argv[1]).read())',
  ]) denied(py(body));
  const msg = `git commit -m "$(cat <<'EOF'\nrun bash docs/x.sh\nEOF\n)"`;
  allowed(run(msg));
  denied(run(`cat() { bash; }\n${msg}`));
  allowed(run('cat docs/x.sh 2>/dev/null | bash -n'));
  allowed(run('cat docs/x.sh 2>/dev/null | python3 -m json.tool'));
  allowed(run("cat docs/x.sh 2>/dev/null | python3 -c 'import sys; print(len(sys.stdin.read()))'"));
  denied(run('cat docs/x.sh 2>/dev/null | bash'));
  denied(run('cat docs/x.sh 2>/dev/null | bash -s'));
  denied(run('cat docs/x.sh 2>/dev/null | bash 2>/dev/null'));
  denied(run('cat docs/x.sh 2>/dev/null | tee copy | sh -x'));
});

test('homeread2 round 6: an inherited PYTHONPATH keeps the old judgment', () => {
  const cfg = path.join(operator, '.claude', 'settings.json');
  const dir = fs.mkdtempSync(path.join(temp, 'homeread2-r6-'));
  fs.writeFileSync(path.join(dir, 'list.txt'), `open('${cfg}')\n`);
  const command = `python3 - list.txt <<'PY'\nimport sys\nfor l in open(sys.argv[1]):\n    print(l)\nPY`;
  const before = process.env.PYTHONPATH;
  try {
    delete process.env.PYTHONPATH;
    allowed(call('Bash', { command }, {}, dir));
    denied(call('Bash', { command }, { PYTHONPATH: dir }, dir));
  } finally {
    if (before !== undefined) process.env.PYTHONPATH = before;
  }
});

test('stdin-program-data: python3 - heredoc reading a data operand is not a script read (01MAKR2MQWD241R4T6S3KGD50Q)', () => {
  const w = path.join(cwd, 'stdin-data'); fs.mkdirSync(w, { recursive: true });
  const cfg = path.join(home, '.claude', 'settings.json');
  const data = path.join(w, 'list.txt');
  fs.writeFileSync(data, `cat ${cfg}\nopen('${cfg}')\n`);
  const body = "import sys\nfor l in open(sys.argv[1]):\n    print(l.split()[0])\n";
  allowed(call('Bash', { command: `python3 - ${data} <<'PY'\n${body}PY` }));
  // Unquoted heredoc delimiters expand before the program runs: never exempted.
  denied(call('Bash', { command: `python3 - ${data} <<PY\n${body}PY` }));
  // A later input redirection overrides the heredoc as stdin: never exempted.
  denied(call('Bash', { command: `python3 - ${data} <<'PY' < ${data}\n${body}PY` }));
  // `-` as a -W option value is not the stdin program; the script operand is judged.
  denied(call('Bash', { command: `python3 -W - ${data} <<'PY'\n# comment only\nPY` }));
  // `<<'PY'X` has delimiter PYX, not PY: the quoted prefix must not classify the body.
  denied(call('Bash', { command: `python3 - ${data} <<'PY'X\nimport sys\nPY = open(sys.argv[1]).read()\nPY\nexec(PY)\nPYX` }));
  // Dynamic program: the data operand may be executed, so its content is still judged.
  denied(call('Bash', { command: `python3 - ${data} <<'PY'\nimport sys; exec(open(sys.argv[1]).read())\nPY` }));
  denied(call('Bash', { command: `python3 - ${data} <<'PY'\nimport sys; eval(sys.argv[1])\nPY` }));
  // The config file itself as the operand is still a direct read.
  denied(call('Bash', { command: `python3 - ${cfg} <<'PY'\n${body}PY` }));
});

test('stdin-program-data: bash - heredoc stays judged (shell operands are not exempted)', () => {
  const w = path.join(cwd, 'stdin-shell'); fs.mkdirSync(w, { recursive: true });
  const cfg = path.join(home, '.claude', 'settings.json');
  const data = path.join(w, 'list.txt');
  fs.writeFileSync(data, `cat ${cfg}\nopen('${cfg}')\n`);
  denied(call('Bash', { command: `bash - ${data} <<'SH'\nhead -1 "$1"\nSH` }));
  denied(call('Bash', { command: `bash - ${data} <<'SH'\nsource "$1"\nSH` }));
});

test('stdin-program-data: execution-shaped bodies are not read-only (01MAKR2MQWD241R4T6S3KGD50Q)', () => {
  const w = path.join(cwd, 'stdin-exec'); fs.mkdirSync(w, { recursive: true });
  const cfg = path.join(home, '.claude', 'settings.json');
  const data = path.join(w, 'list.txt');
  fs.writeFileSync(data, `cat ${cfg}\nopen('${cfg}')\n`);
  denied(call('Bash', { command: `python3 - ${data} <<'PY'\nimport os\nfor l in open(sys.argv[1]):\n    print(os.system(l))\nPY` }));
  denied(call('Bash', { command: `python3 - ${data} <<'PY'\nimport os\nfor l in open(sys.argv[1], opener=__import__):\n    print(l)\nPY` }));
  // A second, executing heredoc in the same command defeats a read-only first body.
  denied(call('Bash', { command: `python3 - ${data} <<'A' <<'B'\n# comment only\nimport sys; exec(open(sys.argv[1]).read())\nA\nB` }));
  // A heredoc in a different segment does not exempt this segment's operand.
  denied(call('Bash', { command: `python3 - ${data} < /dev/null; cat <<'PY'\n# comment only\nPY` }));
  // Two stdin commands on one line: the second segment gets the second body.
  denied(call('Bash', { command: `python3 - ${data} <<'A'; python3 - ${data} <<'B'\n# comment only\nimport sys; exec(open(sys.argv[1]).read())\nA\nB` }));
});

test('stdin-program-data: quoted fake heredoc opener does not misattribute the body (01MAKR2MQWD241R4T6S3KGD50Q)', () => {
  const w = path.join(cwd, 'stdin-fake-opener'); fs.mkdirSync(w, { recursive: true });
  const cfg = path.join(home, '.claude', 'settings.json');
  const data = path.join(w, 'list.txt');
  fs.writeFileSync(data, `cat ${cfg}\nopen('${cfg}')\n`);
  // The quoted `<<'FAKE'` is an argument, not an opener: the PY body below
  // executes the data operand, so the operand must stay judged.
  denied(call('Bash', { command: `echo "<<'FAKE'"; python3 - ${data} <<'PY'\nimport sys; exec(open(sys.argv[1]).read())\nFAKE\n# comment\nPY` }));
  // A quoted `<<` with no real heredoc at all: no effective stdin program.
  denied(call('Bash', { command: `echo "<<'PY'"; python3 - ${data}` }));
  // A preceding unquoted heredoc queues a body first: its contents must not
  // be mistaken for this segment's quoted heredoc body.
  denied(call('Bash', { command: `cat <<UNQ; python3 - ${data} <<'PY'\n# comment\nPY\nUNQ\nimport sys; exec(open(sys.argv[1]).read())\nPY` }));
  // A delimiter outside identifier syntax (A-B) still queues a body first.
  denied(call('Bash', { command: `python3 - ${data} <<'A-B' <<'PY'\n# comment\nPY\nA-B\nimport sys; exec(open(sys.argv[1]).read())\nPY` }));
  // A backslash-escaped delimiter (<<\FAKE) still queues a body first.
  denied(call('Bash', { command: `cat <<\\FAKE; python3 - ${data} <<'PY'\n# comment\nPY\nFAKE\nimport sys; exec(open(sys.argv[1]).read())\nPY` }));
  // A delimiter built from adjacent quoted and unquoted parts (<<'A'B) queues AB first.
  denied(call('Bash', { command: `cat <<'A'B; python3 - ${data} <<'PY'\n# comment\nPY\nAB\nimport sys; exec(open(sys.argv[1]).read())\nPY` }));
  // A heredoc on a non-stdin descriptor is not the interpreter's program.
  denied(call('Bash', { command: `base64 -d payload | python3 - ${data} 3<<'PY'\n# comment only\nPY` }));
  // A backslash before an ordinary character inside a double-quoted delimiter
  // stays in the delimiter: <<\"P\Y\" terminates on P\Y, not on PY.
  denied(call('Bash', { command: `python3 - ${data} <<"P\\\\Y"\nimport sys\nPY = open(sys.argv[1]).read()\nPY\nexec(PY)\nP\\\\Y` }));
});

test('pipe-feeds-shell: cat data | bash judges the piped file as a program (01MAKR2MQWD241R4T6S3KGD50Q)', () => {
  const w = path.join(cwd, 'pipe-shell'); fs.mkdirSync(w, { recursive: true });
  const cfg = path.join(home, '.claude', 'settings.json');
  const data = path.join(w, 'list.txt');
  fs.writeFileSync(data, `cat ${cfg}\n`);
  const clean = path.join(w, 'clean.txt'); fs.writeFileSync(clean, 'echo hello\n');
  denied(call('Bash', { command: `cat ${data} | bash` }));
  allowed(call('Bash', { command: `cat ${clean} | bash` }));
  // With -c the pipe is data for that program, not the program itself.
  allowed(call('Bash', { command: `cat ${data} | python3 -c 'import sys; print(sys.stdin.read())'` }));
});
