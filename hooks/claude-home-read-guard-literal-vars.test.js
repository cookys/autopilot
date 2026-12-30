'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tempBase = os.tmpdir();
try {
  const cwdReal = fs.realpathSync(process.cwd());
  const tmpReal = fs.realpathSync(tempBase);
  if (tmpReal === cwdReal || tmpReal.startsWith(`${cwdReal}${path.sep}`)) tempBase = path.resolve(cwdReal, '..');
} catch { /* os.tmpdir stays */ }
const temp = fs.realpathSync(fs.mkdtempSync(path.join(tempBase, 'literal-vars-guard-')));
const home = path.join(temp, 'homes', 'seat');
const cwd = path.join(temp, 'project');
const ownHash = cwd.replace(/[^a-zA-Z0-9]/g, '-');
const DOT = '.claude';
const gateLog = path.join(temp, 'gate.jsonl');
const profile = path.join(home, `${DOT}-pools`, 't');
const env = { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), CLAUDE_PROJECT_DIR: cwd, AUTOPILOT_GATE_MODE_LOG: gateLog };
process.env.AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS = '*';
const { handle } = require('./claude-home-read-guard');

const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(path.join(home, '.local'), { recursive: true });
fs.mkdirSync(path.join(home, 'fleet-a'), { recursive: true });
fs.mkdirSync(path.join(home, 'live'), { recursive: true });
put(path.join(home, DOT, 'settings.json'), '{}');
put(path.join(home, DOT, '.credentials.json'), '{}');
const defaultOwn = path.join(home, DOT, 'projects', ownHash);
const defaultTranscript = put(path.join(defaultOwn, 'one.jsonl'), '{"type":"assistant"}\n');
const defaultMemory = put(path.join(defaultOwn, 'memory', 'note.md'), 'note\n');
const defaultOther = put(path.join(home, DOT, 'projects', '-other', 'two.jsonl'), '{"type":"assistant"}\n');
fs.mkdirSync(profile, { recursive: true });

test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

function withEnv(merged, fn) {
  const old = {};
  for (const k of Object.keys(merged)) old[k] = process.env[k];
  Object.assign(process.env, merged);
  try { return fn(); }
  finally { for (const k of Object.keys(merged)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
}
function run(command, config = profile) {
  return withEnv({ ...env, CLAUDE_CONFIG_DIR: config }, () => handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }));
}
function runRead(filePath, config = profile) {
  return withEnv({ ...env, CLAUDE_CONFIG_DIR: config }, () => handle({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: filePath }, cwd }));
}
const denied = (command, config) => assert.equal(run(command, config)?.hookSpecificOutput?.permissionDecision, 'deny', command);
const allowed = (command, config) => assert.equal(run(command, config), null, command);

test('literal-vars: plain config read denied with segment tag', () => {
  const r = run(`cat ~/${DOT}/settings.json`);
  assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /第 1 段：cat/);
});

test('literal-vars: assigned and sliced variables denied', () => {
  denied(`d=${DOT}; cat ~/$d/settings.json`);
  denied(`d=${DOT}; cat ~/\${d:0:7}/settings.json`);
});

test('literal-vars: for-loop values denied', () => {
  denied(`for f in ${DOT}/settings.json; do cat ~/$f; done`);
  denied(`for f in .bashrc ${DOT}/settings.json; do cat ~/$f; done`);
});

test('literal-vars: concatenated variables denied, including redirect input', () => {
  denied('a=.cla; b=ude; cat ~/$a$b/.credentials.json');
  denied('a=.cla; b=ude; cat < ~/$a$b/settings.json');
});

test('literal-vars: find pattern with exec denied, negated pattern alone also denied via home root', () => {
  denied(`find ~ -path '*/${DOT}/*' -name settings.json -exec cat {} +`);
  denied(`find ~ -not -path '*/node_modules/*' -name settings.json -exec cat {} +`);
});

test('literal-vars: quoted heredoc body naming config denied', () => {
  denied(`cat > /tmp/zz/a.py; python3 - <<'EOF'\nprint(open('${home}/${DOT}/settings.json').read())\nEOF`);
});

test('literal-vars: unquoted heredoc expands assigned config path', () => {
  denied(`P=~/${DOT}/settings.json; python3 - <<EOF\nprint(open('$P').read())\nEOF`);
});

test('literal-vars: other project under default config dir denied', () => {
  denied(`cat ${defaultOther}`);
});

test('literal-vars: ordinary literal assignments allowed', () => {
  allowed('f=.config/fleet/hub.toml; b=$f.bak.$(date +%s); cp -p ~/$f ~/$b; echo "restore: cp -p ~/$b ~/$f"');
  allowed('for f in .config/fleet/hub.toml .bashrc; do sha256sum ~/$f; done');
});

test('literal-vars: an unassigned slice right under the home is denied, it may hold a glob; under a fixed folder it is allowed', () => {
  for (const s of ['0:1', '0:2', '0:3']) for (const tail of ['/a', '/settings.json']) denied(`cat ~/\${x:${s}}${tail}`);
  allowed('cat ~/projects/${x:0:3}/a');
});

test('literal-vars: negated find pattern with local roots allowed', () => {
  allowed(`find ~/.local ~/fleet* ~/live -maxdepth 7 -name 'fleet-hub' -not -path '*/node_modules/*' 2>/dev/null | head`);
});

test('literal-vars: quoted heredoc mentioning pm--claude data allowed', () => {
  allowed(`cd /tmp && cat > /tmp/zz/stub.py 2>/dev/null || true; python3 - <<'EOF'\nx("{}/{}/pm--claude")\nEOF`);
});

test('literal-vars: slices longer than three characters keep the home-adjacent deny', () => {
  for (const s of ['0:7', '0:4']) denied(`cat ~/\${x:${s}}/settings.json`);
});

test('literal-vars: a replaced value no longer counts, a possibly live one still does', () => {
  put(path.join(home, '.tmux', 'settings.json'), '{}');
  allowed(`d=${DOT}; d=.tmux; cat ~/$d/settings.json`);
  allowed(`d=${DOT} && d=.tmux && cat ~/$d/settings.json | head`);
  denied(`d=.tmux; d=${DOT}; cat ~/$d/settings.json`);
  denied(`d=${DOT}; cat ~/$d/settings.json; d=.tmux`);
  denied(`d=${DOT}; false && d=.tmux; cat ~/$d/settings.json`);
  denied(`d=${DOT}; false || d=.tmux; cat ~/$d/settings.json`);
  denied(`d=${DOT}; if false; then d=.tmux; fi; cat ~/$d/settings.json`);
  denied(`d=${DOT}; (d=.tmux); cat ~/$d/settings.json`);
  denied(`d=${DOT}; d=.tmux | cat; cat ~/$d/settings.json`);
  denied(`d=${DOT}; d=.tmux & cat ~/$d/settings.json`);
  denied(`d=${DOT}; d=.tmux true; cat ~/$d/settings.json`);
  denied(`d=${DOT}; d=$d; cat ~/$d/settings.json`);
});

test('literal-vars: a value assigned only later does not reach back, unless something can run again', () => {
  const pad = Array.from({ length: 250 }, (_, i) => `v${i}=x`).join('; ');
  for (const lead of ['', `${pad}; `, 'if true; then x=1; fi; ']) {
    allowed(`${lead}cat ~/$d/settings.json; d=${DOT}`);
    denied(`${lead}d=${DOT}; cat ~/$d/settings.json`);
  }
  denied(`for i in 1 2; do cat ~/$d/settings.json; d=${DOT}; done`);
  denied(`f() { cat ~/$d/settings.json; }; d=${DOT}; f`);
});

test('literal-vars: replacement, negative length and quoted operands follow bash', () => {
  allowed(`d=${DOT}; p=\${d/${DOT}/.tmux}; cat ~/$p/settings.json`);
  allowed(`d=${DOT}; p=\${d//${DOT}/.tmux}; cat ~/$p/settings.json`);
  allowed(`p=${DOT}/worktrees/b1; dst=\${p/${DOT}/projects}; ls ~/$dst`);
  allowed(`v=prefix.tmux.bak; grep -rn x ~/\${v:6:-4}`);
  allowed(`p=${DOT}/projects; q=\${p#"${DOT}/"}; ls ~/$q`);
  denied(`d=.tmux; p=\${d/.tmux/${DOT}}; cat ~/$p/settings.json`);
  denied(`d=.tmux; cat ~/\${d//.tmux/${DOT}}/settings.json`);
  denied(`d=x${DOT}; cat ~/\${d/x}/settings.json`);
  denied(`d=x${DOT}; cat ~/\${d/x/}/settings.json`);
  denied(`v=prefix${DOT}.bak; cat ~/\${v:6:-4}/settings.json`);
});

test('literal-vars: nothing expands inside single quotes', () => {
  allowed(`d=${DOT}; p='$d'; cat ~/$p/settings.json`);
  denied(`d=${DOT}; p="$d"; cat ~/$p/settings.json`);
  denied(`p='${DOT}'; cat ~/$p/settings.json`);
});

test('literal-vars: an escaped dollar or backtick is plain text', () => {
  allowed(`x=${DOT}; d=\\$x; cat ~/$d/settings.json`);
  allowed(`x=${DOT}; d="\\$x"; cat ~/$d/settings.json`);
  denied(`x=${DOT}; d=$x; cat ~/$d/settings.json`);
  denied(`d=.cla\\ude; cat ~/$d/settings.json`);
});

test('literal-vars: a name changed by anything but a plain assignment is not substituted', () => {
  allowed(`d=${DOT}; unset d; cat ~/$d/settings.json`);
  allowed(`d=${DOT}; d+=-notes; cat ~/$d/settings.json`);
  allowed(`d=${DOT}; read -r d < /tmp/zz/n; cat ~/$d/settings.json`);
  allowed(`d=${DOT}; printf -v d %s .tmux; cat ~/$d/settings.json`);
  denied(`d=${DOT}; unset e; cat ~/$d/settings.json`);
  denied(`d=${DOT}; while read -r x; do cat ~/$d/settings.json; done < /tmp/zz/n`);
});

test('literal-vars: a value set for one command does not outlive it', () => {
  allowed(`d=${DOT} true; cat ~/$d/settings.json`);
  allowed(`d=${DOT} bash x.sh; cat ~/$d/settings.json`);
  allowed(`if true; then x=1; fi; d=${DOT} true; cat ~/$d/settings.json`);
  denied(`d=${DOT} bash -c 'cat ~/$d/settings.json'`);
  denied(`d=${DOT} env bash -c 'cat ~/$d/settings.json'`);
  denied(`d=${DOT} > /tmp/zz/o; cat ~/$d/settings.json`);
  denied(`d=${DOT} e=1; cat ~/$d/settings.json`);
  denied(`export d=${DOT}; cat ~/$d/settings.json`);
  denied(`d=${DOT} export d; cat ~/$d/settings.json`);
  denied(`d=${DOT}; d=.tmux true; cat ~/$d/settings.json`);
  denied(`f() { cat ~/$d/settings.json; }; d=${DOT} f`);
});

test('literal-vars: the default dir stays closed when the config dir differs, own records included', () => {
  denied(`tail -5 ${defaultTranscript}`);
  for (const f of [defaultTranscript, defaultMemory]) assert.equal(runRead(f)?.hookSpecificOutput?.permissionDecision, 'deny', f);
});

test('literal-vars: 2000 assignments judged within 2 seconds', () => {
  const assigns = Array.from({ length: 2000 }, (_, i) => `v${i}=x${i}`).join('; ');
  const start = Date.now();
  const r = run(`${assigns}; cat ~/$v1999`);
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start}ms`);
  assert.equal(r, null);
});

test('literal-vars: a short slice with nothing named after it may be the home itself', () => {
  for (const tail of ['', '/', '//', '/.', '/""', '/a/".."/".."']) denied(`cat ~/\${x:0:1}${tail}`);
  denied('find ~/${x:0:1} -name settings.json -exec cat {} +');
  denied('cat ~/".."/seat/${x:0:1}/a');
});

test('literal-vars: a here-doc hides nothing the rest of the command passes in', () => {
  const env = "import os\nopen('/tmp/zz/out', 'w').write(open(os.environ['P']).read())";
  denied(`P=~/${DOT}/settings.json python3 - <<'EOF'\n${env}\nEOF`);
  denied(`export P=~/${DOT}/settings.json; python3 - <<'EOF'\n${env}\nEOF`);
  denied(`cat > /tmp/zz/a; P=~/${DOT}/settings.json python3 - <<'EOF'\n${env}\nEOF`);
  denied(`cat > /tmp/zz/a; python3 - <<'PY'X\n# x\nPY\nopen('/tmp/zz/out','w').write(open('${home}/${DOT}/settings.json').read())\nPYX`);
});

test('literal-vars: costly expansions do not delay the verdict', () => {
  const grow = ['v0=0123456789', ...Array.from({ length: 7 }, (_, i) => `v${i + 1}=${`$v${i}`.repeat(10)}`)].join('; ');
  const glob = `v=${'a'.repeat(2000)}; x=\${v##${'*a'.repeat(30)}*b}; y=\${v%%${'*a'.repeat(30)}*b}`;
  for (const body of [grow, glob]) {
    const start = Date.now();
    denied(`if false; then ${body}; fi; cat ~/${DOT}/settings.json`);
    assert.ok(Date.now() - start < 2000, `took ${Date.now() - start}ms`);
  }
});

test('literal-vars: trimmed values are still followed', () => {
  denied(`d=x/${DOT}; cat ~/\${d##*/}/settings.json`);
  denied(`d=${DOT}/x; cat ~/\${d%%/*}/settings.json`);
  denied(`d=9${DOT}; cat ~/\${d#[!a-z]}/settings.json`);
});
