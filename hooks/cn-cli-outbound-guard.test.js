'use strict';
// PM ruling 01M8JPXD5Y: a Bash command that starts a cloud Chinese-provider CLI must not carry host facts to it.
require('../scripts/lib/test-tmp').isolateTmp('ccog-');
require('../scripts/lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'cn-cli-outbound-guard.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-cli-guard-'));
const home = path.join(dir, 'home');
fs.mkdirSync(home);
// Fake host facts, assembled at run time so this file itself holds no address, key path or serial.
const IP = ['10', '20', '30', '40'].join('.');
const KEY = ['', 'home', 'seat', '.ssh', 'id_ed25519'].join('/');
const SERIAL = 'Serial Number: ' + 'ABC' + '1234567';
const CLEAN = 'Review this plan: split the module in two and add a retry with backoff.';

function run(command, extra = {}) {
  const r = spawnSync('node', [HOOK], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: dir }),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, ...extra },
  });
  return { status: r.status, stderr: r.stderr };
}
const blocked = (r) => { assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /BLOCKED/); };
const allowed = (r) => assert.equal(r.status, 0, r.stderr);

test('positive: a clean draft to kimi passes', () => allowed(run(`kimi -p "${CLEAN}"`)));

test('negative: an internal address to kimi is blocked and not echoed', () => {
  const r = run(`kimi -p "ssh to ${IP} and check the disk"`);
  blocked(r);
  assert.match(r.stderr, /internal_address/);
  assert.ok(!r.stderr.includes(IP), 'the refusal must not echo the match');
});

test('negative: a key path to kimi is blocked', () => {
  const r = run(`kimi -p "the key is at ${KEY}"`);
  blocked(r);
  assert.match(r.stderr, /key_path/);
});

test('negative: a host serial number to kimi is blocked', () => {
  const r = run(`kimi -p "host facts: ${SERIAL}"`);
  blocked(r);
  assert.match(r.stderr, /host_serial/);
});

test('negative: a host short name from the host list is blocked; without the list it only warns', () => {
  const list = path.join(dir, 'hosts.json');
  fs.writeFileSync(list, JSON.stringify({ strong: ['zz-testhost-01'], contextual: [] }));
  const r = run('kimi -p "check disk on zz-testhost-01"', { AUTOPILOT_LEAK_GUARD_HOSTS: list });
  blocked(r);
  assert.match(r.stderr, /host_name/);
  assert.ok(!r.stderr.includes('zz-testhost-01'), 'the refusal must not echo the host');
  allowed(run('kimi -p "check disk on zz-testhost-01"', { AUTOPILOT_LEAK_GUARD_HOSTS: path.join(dir, 'missing.json') }));
  allowed(run('grok -p "check disk on zz-testhost-01"', { AUTOPILOT_LEAK_GUARD_HOSTS: list }));
});

test('control: the same dirty drafts to codex or grok pass', () => {
  for (const cli of ['codex', 'grok', 'claude']) {
    allowed(run(`${cli} -p "ssh to ${IP}; key ${KEY}; ${SERIAL}"`));
  }
});

test('the content can arrive by file, redirect, heredoc, pipe or a shell -c wrapper', () => {
  const plan = path.join(dir, 'plan.md');
  fs.writeFileSync(plan, `plan\nhost ${IP}\n`);
  blocked(run('kimi -p < plan.md'));
  blocked(run('cat plan.md | kimi -p'));
  blocked(run('kimi --prompt-file plan.md'));
  blocked(run(`kimi -p <<'EOF'\nuse ${KEY}\nEOF`));
  blocked(run(`bash -c 'kimi -p "${SERIAL}"'`));
  blocked(run(`timeout 60 env X=1 kimi -p "host ${IP}"`));
  fs.writeFileSync(plan, `${CLEAN}\n`);
  allowed(run('kimi -p < plan.md'));
});

test('other barred families are covered, and a word that merely mentions kimi is not a CLI', () => {
  blocked(run(`qwen -p "host ${IP}"`));
  blocked(run(`qodercli -p "host ${IP}"`));
  allowed(run(`echo "kimi is at ${IP}"`));
  allowed(run(`grep kimi notes-${IP}.txt`));
});

// Read-only look at a CN CLI's own work directory is not a call to the CLI (hangar 01M8QYRT64, PM ruling 01M8QYQ4CG).
test('read-only reads of a CN work directory pass, even when the file holds host facts', () => {
  const wire = path.join(dir, '.kimi-code', 'sessions', 'a');
  fs.mkdirSync(wire, { recursive: true });
  fs.writeFileSync(path.join(wire, 'wire.jsonl'), `{"host":"${IP}","key":"${KEY}"}\n`);
  allowed(run(`grep -c host ${path.join(wire, 'wire.jsonl')}`));
  allowed(run(`cat ${path.join(wire, 'wire.jsonl')} | grep host`));
  allowed(run(`cd ${dir}/.kimi-code && ls sessions`));
  allowed(run(`python3 - <<'EOF'\nimport json\n.kimi-code/sessions/a/wire.jsonl\nkimi-wire.jsonl\nEOF`));
  allowed(run(`python3 - <<EOF\nkimi\nqwen -p "host ${IP}"\nEOF`));
  allowed(run(`./kimi_wire_dump.py ${path.join(wire, 'wire.jsonl')}`));
  allowed(run(`.kimi-code/ ${path.join(wire, 'wire.jsonl')}`));
});

test('calling the CLI is still blocked: by name, by path into its work directory, in a pipe or in a heredoc', () => {
  const wire = path.join(dir, '.kimi-code', 'sessions', 'a', 'wire.jsonl');
  blocked(run(`kimi -p "host ${IP}"`));
  blocked(run(`${path.join(dir, '.kimi-code', 'bin', 'kimi')} -p "host ${IP}"`));
  blocked(run(`cat ${wire} | kimi -p`));
  blocked(run(`kimi -p <<'EOF'\nhost ${IP}\nEOF`));
  blocked(run(`python3 - <<EOF\nEOF\nkimi -p "host ${IP}"`));
  // a heredoc fed to a shell is commands, not data
  blocked(run(`bash <<EOF\nkimi -p "host ${IP}"\nEOF`));
  blocked(run(`cat <<EOF | sh\nkimi -p "host ${IP}"\nEOF`));
});

test('the test-only switch turns the guard off', () => {
  allowed(run(`kimi -p "host ${IP}"`, { AUTOPILOT_TEST_CN_GATE_OFF: '1' }));
});

test('non-Bash tools, empty input and garbage input pass silently', () => {
  const r = spawnSync('node', [HOOK], { input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/x' } }), encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(spawnSync('node', [HOOK], { input: '', encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('node', [HOOK], { input: '{nope', encoding: 'utf8' }).status, 0);
});

// BL-0542 (tightening only): a call inside a double-quoted substitution runs, so it is blocked.
test('a real call inside a double-quoted substitution is blocked, also when its end is uncertain', () => {
  blocked(run(`echo "$(kimi -p ${IP})"`));
  blocked(run(`echo "\`kimi -p ${IP}\`"`));
  blocked(run(`echo "$(echo "$(kimi -p ${IP})")"`));
  blocked(run(`echo "$((kimi -p ${IP}); true)"`));
  blocked(run(`echo "$(date # )\nkimi -p ${IP})"`));
  blocked(run(`echo "$(date # don't\nkimi -p ${IP})"`));
  blocked(run(`echo "\`date # don't\nkimi -p ${IP}\`"`));
  blocked(run(`echo "$(case x in x) kimi -p ${IP};; esac)"`));
  blocked(run(`echo "\`echo \\\`kimi -p ${IP}\\\`\`"`));
});

// A `#` is never treated as a comment: guessing wrong would drop a command that runs.
test('a call is not lost behind a # or a substitution', () => {
  blocked(run(`echo $(printf x)#; kimi -p ${IP}`));
  blocked(run(`echo x #; kimi -p ${IP}`));
  blocked(run(`echo "\`date # don't\n\`"; kimi -p ${IP}`));
  blocked(run(`X=$(date +%s) kimi -p ${IP}`));
});

test('a single-quoted substitution is literal text', () => {
  allowed(run(`echo '$(kimi -p ${IP})'`));
});

// Fleet-Task 01M9QWZF9DYPS64AX8S8AX4BXN: /usr/local/sbin/hangar-* is a local root tool on the build hosts
// (its name merely contains a barred family token), not a cloud Chinese CLI. Only this exact absolute
// prefix with a hangar basename is exempt.
test('a local hangar tool under /usr/local/sbin is not a CN cloud CLI', () => {
  const cmd = `/usr/local/sbin/hangar-glm-switch plan --host ${IP}`;
  allowed(run(cmd));
  allowed(run(`bash -c '${cmd}'`));
});

test('the hangar exemption is narrow: bare name, other dirs, and other basenames judge as before', () => {
  blocked(run(`hangar-glm-switch plan --host ${IP}`));
  blocked(run(`/tmp/hangar-glm-switch plan --host ${IP}`));
  blocked(run(`/usr/local/bin/hangar-glm-switch plan --host ${IP}`));
  blocked(run(`/usr/local/sbin/glm-cli plan --host ${IP}`));
  blocked(run(`/usr/local/sbin/../bin/hangar-glm plan --host ${IP}`));
  blocked(run(`/usr/local/sbin/../bin/hangar-glm-switch plan --host ${IP}`));
});

test('a real cloud CLI stays blocked next to the hangar exemption', () => {
  blocked(run(`kimi -p "host ${IP}"`));
  blocked(run(`qwen -p "host ${IP}"`));
  blocked(run(`bash -c 'kimi -p "host ${IP}"'`));
});

test('a NUL-embedded token that normalizes into /usr/local/sbin/hangar* is still a CN CLI', () => {
  const { cnClis } = require('../hooks/cn-cli-outbound-guard.js');
  const tok = '/usr/bin/kimi\0/../../../../usr/local/sbin/hangar-glm-switch';
  assert.ok(cnClis(`${tok} -p "x"`).length > 0, 'execve stops at NUL and runs kimi');
});

test('subdirectory, dot-dot and brace forms under /usr/local/sbin do not earn the local hangar allow', () => {
  const { cnClis } = require('../hooks/cn-cli-outbound-guard.js');
  for (const tok of ['/usr/local/sbin/sub/hangar-glm-switch', '/usr/local/sbin/sub/../hangar-glm-switch', '/usr/local/sbin/{../../bin/kimi,a/hangar-glm}']) {
    assert.ok(cnClis(`${tok} -p "x"`).length > 0, tok);
  }
});

// Fleet-Task 01MAENGGG0APPDYKH2Y2QA0P0P: only file-only programs and `for` loops over
// non-barred names may keep a brace list as one word; wrappers, assignments and exec-arg programs
// keep splitting, so a CLI smuggled as a brace item is still blocked.
test('a brace list as an argument of an ordinary program is not mistaken for a CN CLI', () => {
  allowed(run(`ls -d /tmp/x/{autopilot,fleet,codeforge,fleet-glm}--claude ${IP}`));
  allowed(run(`cp /tmp/{glm-a,glm-b}.txt /tmp/out/ ${IP}`));
  // unchanged splitting for lists without a comma
  allowed(run(`ls /tmp/{1..3} ${IP}`));
  allowed(run(`ls {} ${IP}`));
  // the real false-positive form: a `for` over directory names that merely contain family tokens
  allowed(run(`for q in /a/b/{autopilot,fleet,codeforge,fleet-glm}--claude/x.json; do ls "$q"; done ${IP}`));
  allowed(run(`ls /a/{autopilot,fleet-glm}--claude/x ${IP}`));
  allowed(run(`cp f.{js,bak} /b ${IP}`));
});

test('a brace list that names a CN CLI still blocks', () => {
  blocked(run(`{kimi,-p,hi} ${IP}`));
  blocked(run(`env {kimi,-p,hi} ${IP}`));
  blocked(run(`timeout 5 {kimi,-p,hi} ${IP}`));
  blocked(run(`xargs {kimi,-p} ${IP}`));
  blocked(run(`xargs -I{} kimi {} ${IP}`));
  blocked(run(`{ kimi -p "${IP}"; }`));
  blocked(run(`ls /tmp/{a,b}; kimi -p "${IP}"`));
  blocked(run(`ls /tmp/{a,b} | kimi -p "${IP}"`));
  blocked(run(`sh -c 'kimi -p "${IP}"'`));
  blocked(run(`ssh h {kimi,-p} ${IP}`));
  blocked(run(`for m in {kimi,qwen}; do $m -p "x"; done ${IP}`));
  blocked(run(`if true; then {kimi,-p,hi}; fi ${IP}`));
  blocked(run(`2>/dev/null {kimi,-p,hi} ${IP}`));
  blocked(run(`env -u TMPDIR {kimi,-p,hi} ${IP}`));
  blocked(run(`timeout -s KILL 5 {kimi,-p,hi} ${IP}`));
  blocked(run(`set -- {kimi,-p,hi}; "$@" ${IP}`));
  blocked(run(`A=x{a,b}y {kimi,-p,hi} ${IP}`));
  blocked(run(`echo {kimi,-p} | bash ${IP}`));
  blocked(run(`for m in {a,kimi}; do $m -p x; done ${IP}`));
  blocked(run(`ls {a,b}; {kimi,-p,hi} ${IP}`));
  blocked(run(`bash -c {kimi,-p} ${IP}`));
  // the first word is judged raw: a redirect or env assignment glued to a file-only program
  // name must not basename its way past the brace list (Fleet-Task 01MAENGGG0APPDYKH2Y2QA0P0P)
  blocked(run(`2>/tmp/cat {kimi,-p,hi} ${IP}`));
  blocked(run(`>/tmp/ls {kimi,-p,hi} ${IP}`));
  blocked(run(`PAGER=/bin/cat env -u X {kimi,-p,hi} ${IP}`));
});

const CALL = `kimi -p "host ${IP}"`;

[
  ['true # <<X', CALL],
  ['ls # see <<X', CALL],
  ['echo "<<X"', CALL],
  ["echo '<<X'", CALL],
  ['echo "a', '<<X', 'b"', CALL],
  ['echo $((1<<n))', CALL],
  ['((a=1<<b))', CALL],
  ['cat <<<word', CALL],
  ['echo \\<<X', CALL],
  ['cat <<END.1', 'body', 'END.1', CALL],
  ['cat <<\\END', 'body', 'END', CALL],
  ['cat <<EOF', 'text', CALL],
  ['cat <<EOF', ' EOF', "don't", 'EOF', CALL],
  ["# don't", CALL],
  ['# x \\', CALL],
  ['cat <<A <<B', 'x', 'A', 'y', 'B', CALL],
  ['pct=$(( ((done + 1) * 100) / total ))', "# don't", CALL],
  ["bash <<'EOF'", "# don't", CALL, 'EOF'],
  ['x=$(cat <<EOF', 'text', 'EOF)', "# don't", CALL],
  ["cat <<'EOF' \\", '  | bash', CALL, 'EOF'],
  ['bash \\', "  <<'EOF'", CALL, 'EOF'],
  ['cat <<\'EOF\' | bash -s "line1', 'line2"', CALL, 'EOF'],
  ['bash -s "line1', 'line2" <<\'EOF\'', CALL, 'EOF'],
].forEach((lines, i) => {
  test(`cn-cli-outbound-guard.js:159 group A ${i + 1}`, () => blocked(run(lines.join('\n'))));
});

[
  ['cat > notes.txt <<EOF', CALL, 'EOF'],
  ['git commit -m "$(cat <<\'EOF\'', `kimi host ${IP}`, 'EOF', ')"'],
  ['cat <<-EOF', `\tkimi ${IP}`, '\tEOF'],
  ['cat <<A <<B', 'x', 'A', `kimi ${IP}`, 'B'],
  ["cat <<EOF # it's a note", `kimi ${IP}`, 'EOF'],
  ['python3 - <<"PY" | tee out.txt', `kimi ${IP}`, 'PY'],
  ['echo $((1<<2)) # <<X', `ls ${IP}`],
  ['pct=$(( ((done + 1) * 100) / total ))', 'cat <<EOF', `kimi ${IP}`, 'EOF'],
  ['x=$(( (a + (b)) << 1 ))', `ls ${IP}`],
  ['((cd a) && ls)', 'cat <<EOF', `kimi ${IP}`, 'EOF'],
  ['cat <<EOF \\', '  > out.txt', `kimi ${IP}`, 'EOF'],
].forEach((lines, i) => {
  test(`cn-cli-outbound-guard.js:159 group N ${i + 1}`, () => allowed(run(lines.join('\n'))));
});

// Supplemental (block-only): shapes the original parser misses. Each negative
// was allowed before the supplement; controls must stay allowed.
test('supplement A: a heredoc fed to a shell glued to ; or << is judged by its body', () => {
  blocked(run(`echo hi;sh <<EOF\nkimi -p "host ${IP}"\nEOF`));
  blocked(run(`sh<<EOF\nkimi -p "host ${IP}"\nEOF`));
  blocked(run(`echo hi && sh<<EOF\nkimi -p "host ${IP}"\nEOF`));
  allowed(run(`echo hi;sh <<EOF\necho clean\nEOF`));
});

test('supplement A controls: ;sh in a comment or quotes is not a shell heredoc', () => {
  allowed(run(`kimi -p "clean" # ;sh <<EOF`));
  allowed(run(`kimi -p ";sh <<EOF"`));
});

test('supplement B: --flag="path with spaces" and spaced quoted paths are read', () => {
  fs.writeFileSync(path.join(dir, 'plan file.md'), `host ${IP}\n`);
  blocked(run('kimi --prompt-file="plan file.md"'));
  blocked(run("kimi --prompt-file='plan file.md'"));
  blocked(run('kimi -p "clean" "plan file.md"'));
  fs.writeFileSync(path.join(dir, 'plan file.md'), `${CLEAN}\n`);
  allowed(run('kimi --prompt-file="plan file.md"'));
});

test('supplement B control: a redirect target with spaces is not read, even if it exists with host facts', () => {
  fs.writeFileSync(path.join(dir, 'out file.txt'), `host ${IP}\n`);
  allowed(run('kimi -p "clean" > "out file.txt"'));
  allowed(run('kimi -p "clean" >> "out file.txt"'));
});

// Fix 1: only the segment that receives the heredoc decides whether it is a shell.
test('supplement A: a heredoc fed to cat after a shell command is data, not a shell', () => {
  allowed(run(`echo hi;sh -c true; cat <<EOF\nkimi -p "host ${IP}"\nEOF`));
  allowed(run(`echo hi;sh -c true | cat <<EOF\nkimi -p "host ${IP}"\nEOF`));
  blocked(run(`echo hi;sh <<EOF\nkimi -p "host ${IP}"\nEOF`));
});

// Fix 2: only the body fed to the shell is sent; host facts before it are not.
test('supplement A: a clean shell heredoc body passes even when the prefix carries host facts', () => {
  allowed(run(`echo host ${IP};sh <<EOF\nkimi -p "${CLEAN}"\nEOF`));
  blocked(run(`echo clean;sh <<EOF\nkimi -p "host ${IP}"\nEOF`));
});

// Fix 3: quoted candidates come only from the detected CLI segment; comments and other commands are ignored.
test('supplement B: quoted paths in other commands or in a comment are not read', () => {
  fs.writeFileSync(path.join(dir, 'plan file.md'), `host ${IP}\n`);
  allowed(run('echo "plan file.md"; kimi -p "clean"'));
  allowed(run('grok -p "clean" "plan file.md"; kimi -p "clean"'));
  allowed(run('kimi -p "clean" # "plan file.md"'));
  blocked(run('kimi -p "clean" "plan file.md"'));
});

// Fix 4: a quoted span spanning lines is skipped whole; inner quotes are prompt text, not filenames.
test('supplement B: a multi-line quoted prompt does not expose inner quotes as file paths', () => {
  fs.writeFileSync(path.join(dir, 'plan file.md'), `host ${IP}\n`);
  allowed(run(`kimi -p "line one\n'plan file.md'\nline two"`));
  allowed(run(`kimi -p 'line one\n"plan file.md"\nline two'`));
});

test('supplement A: heredoc receiver is only the segment-head shell program', () => {
  allowed(run(`cat > deploy.sh<<EOF\nkimi -p "host ${IP}"\nEOF`));
  allowed(run(`tee run.sh<<EOF\nkimi -p "host ${IP}"\nEOF`));
  allowed(run(`grep sh<<EOF\nkimi -p "host ${IP}"\nEOF`));
  allowed(run(`sh.py <<EOF\nkimi -p "host ${IP}"\nEOF`));
  blocked(run(`echo hi;sh <<EOF\nkimi -p "host ${IP}"\nEOF`));
  blocked(run(`sh<<X\nkimi -p "host ${IP}"\nX`));
});

test('supplement A: sh <<EOF inside a multi-line quoted string is not a heredoc', () => {
  allowed(run(`git commit -m "start\nsh <<EOF\nkimi -p \\"host ${IP}\\"\nend"\nEOF`));
});

test('supplement B: a backslash outside quotes does not misalign quote pairing', () => {
  fs.writeFileSync(path.join(dir, 'plan file.md'), `host ${IP}\n`);
  blocked(run('kimi -p a\\"b "plan file.md"'));
});

// Fix 5: a ~300KB command is judged within 2 seconds.
test('supplement: a ~300KB command is judged within 2 seconds', () => {
  const padding = '--prompt-file="x y" '.repeat(15000);
  const big = 'clean word '.repeat(20000);
  const cmd = `kimi -p "${big}" ${padding}`;
  assert.ok(cmd.length >= 300 * 1024, `fixture is ${cmd.length} bytes`);
  const started = Date.now();
  allowed(run(cmd));
  assert.ok(Date.now() - started < 2000, 'judgement exceeded 2 seconds');
});

// Unquoted heredoc bodies are expanded: command substitutions inside them run.
test('unquoted heredoc: $(kimi ...) in the body executes and blocks', () => {
  blocked(run(`cat <<123\n$(kimi -p "host ${IP}")\n123`));
  blocked(run(`cat <<EOF\n\`kimi -p "host ${IP}"\`\nEOF`));
});
test('quoted heredoc: $(kimi ...) in the body is literal and stays allowed', () => {
  allowed(run(`cat <<'EOF'\n$(kimi -p "host ${IP}")\nEOF`));
});
test('unquoted heredoc: plain body lines are data, arithmetic does not execute', () => {
  allowed(run(`cat <<EOF\nkimi -p "host ${IP}"\nEOF`));
  allowed(run(`cat <<EOF\n$((1 + 2))\nEOF`));
});
test('unquoted heredoc: a quoted ) inside $(...) does not end the substitution early', () => {
  blocked(run(`cat <<EOF\n$(printf ')'; kimi -p 'host ${IP}')\nEOF`));
});
test('unquoted heredoc: an escaped \\$(...) is literal data', () => {
  allowed(run(`cat <<EOF\n\\$(kimi -p "host ${IP}")\nEOF`));
});
test('unquoted heredoc: a ) inside a comment or nested quoted substitution does not hide the call', () => {
  blocked(run(`cat <<EOF\n$( # )\nkimi ${IP}\n)\nEOF`));
  blocked(run(`cat <<EOF\n$(printf '%s' "$(printf "x)"; kimi ${IP}")\nEOF`));
});
test('unquoted heredoc: an even run of backslashes leaves the substitution live', () => {
  blocked(run(`cat <<EOF\n\\\\$(kimi ${IP})\nEOF`));
});
