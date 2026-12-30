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
const temp = fs.realpathSync(fs.mkdtempSync(path.join(tempBase, 'ownread-guard-')));
const home = path.join(temp, 'homes', 'seat');
const operator = path.join(temp, 'homes', 'operator');
const cwd = path.join(temp, 'project');
const ownHash = cwd.replace(/[^a-zA-Z0-9]/g, '-');
const DOT = '.claude';
const env = { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), CLAUDE_PROJECT_DIR: cwd };
process.env.AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS = '*';
const { handle } = require('./claude-home-read-guard');

const PAYLOAD = `{"type":"assistant","text":"echo x > ~/${DOT}/settings.json"}\n`;
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };

fs.mkdirSync(cwd, { recursive: true });
put(path.join(cwd, 'shape.js'), "const fs = require('fs');\nconsole.log(fs.readFileSync(process.argv[2], 'utf8').length);\n");
const settings = put(path.join(home, DOT, 'settings.json'), '{}');
const secrets = put(path.join(home, DOT, '.credentials.json'), '{}');
const profile = path.join(home, `${DOT}-pools`, 't');
const projects = path.join(profile, 'projects');
const own = path.join(projects, ownHash);
const mine = put(path.join(own, 'one.jsonl'), PAYLOAD);
const agent = put(path.join(own, 'one', 'subagents', 'agent-a.jsonl'), PAYLOAD);
const other = put(path.join(projects, '-other', 'two.jsonl'), PAYLOAD);
const foreign = put(path.join(operator, DOT, 'projects', ownHash, 'three.jsonl'), PAYLOAD);
const linkOut = path.join(own, 'link.jsonl');
fs.symlinkSync(other, linkOut);
const linkScript = path.join(cwd, 'linked.js');
fs.symlinkSync(mine, linkScript);
const hardSource = put(path.join(projects, '-other', 'hard.jsonl'), PAYLOAD);
const hard = path.join(own, 'hard.jsonl');
fs.linkSync(hardSource, hard);
const FLAG = '--stack-size=2000';
put(path.join(cwd, 'pre.js'), '\n');
put(path.join(cwd, 'run.sh'), `node ${FLAG} shape.js ${mine} 2>&1\n`);
put(path.join(cwd, 'run-other.sh'), `node ${FLAG} shape.js ${other} 2>&1\n`);
put(path.join(cwd, 'fixed.js'), `require('fs').readFileSync(${JSON.stringify(mine)}, 'utf8');\n`);
put(path.join(cwd, 'writer.js'), `require('fs').writeFileSync(${JSON.stringify(settings)}, '{}');\n`);

test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

function run(command, config = profile) {
  const merged = { ...env, CLAUDE_CONFIG_DIR: config };
  const old = {};
  for (const k of Object.keys(merged)) old[k] = process.env[k];
  Object.assign(process.env, merged);
  try { return handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }); }
  finally { for (const k of Object.keys(merged)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
}
const allowed = (command, config) => assert.equal(run(command, config), null, command);
const denied = (command, config) => assert.equal(run(command, config)?.hookSpecificOutput?.permissionDecision, 'deny', command);

test('ownread: own transcript as data argument', () => {
  allowed(`node ${FLAG} shape.js ${mine} 2>&1 | head -c 6000`);
  allowed(`cd ${cwd} && node --max-old-space-size=4096 shape.js ${agent} 2>&1`);
});

test('ownread: path written inside a script', () => {
  allowed('bash run.sh 2>&1');
});

test('ownread: linked projects directory, both spellings', () => {
  const pool = path.join(home, `${DOT}-pools`, 'linked');
  const store = path.join(temp, 'store');
  const real = put(path.join(store, ownHash, 'p.jsonl'), PAYLOAD);
  fs.mkdirSync(pool, { recursive: true });
  fs.symlinkSync(store, path.join(pool, 'projects'));
  allowed(`node ${FLAG} shape.js ${path.join(pool, 'projects', ownHash, 'p.jsonl')} 2>&1`, pool);
  allowed(`node ${FLAG} shape.js ${real} 2>&1`, pool);
});

test('ownread both-allow: script that names its own transcript', () => {
  allowed(`node ${FLAG} fixed.js 2>&1`);
});

test('ownread control: the script body is still judged', () => {
  denied(`node ${FLAG} writer.js ${mine} 2>&1`);
});

test('ownread control: other seat, other project or wide paths stay denied', () => {
  for (const target of [other, foreign, `${projects}/*/two.jsonl`, linkOut, hard, settings, secrets]) {
    denied(`node ${FLAG} shape.js ${target} 2>&1`);
  }
  denied('bash run-other.sh 2>&1');
});

test('ownread control: writing stays denied', () => {
  denied(`node ${FLAG} shape.js ${mine} > ${mine} 2>&1`);
  denied(`node ${FLAG} shape.js ${mine} 2>&1 >> ${mine}`);
});

test('ownread control: transcript executed as a program stays denied', () => {
  for (const command of [
    `node ${mine} 2>&1`,
    `bash ${mine} 2>&1`,
    `source ${mine} 2>&1`,
    `python3 -X dev ${mine} 2>&1`,
    `node linked.js ${mine} 2>&1`,
    `node ${FLAG} shape.js < ${mine} ${mine} 2>&1`,
  ]) denied(command);
});

test('ownread control: flag that runs code, transcript stays denied', () => {
  for (const command of [
    `node -e 'console.log(1)' ${mine} 2>&1`,
    `node -p '1' ${mine} 2>&1`,
    `node --eval=1 shape.js ${mine} 2>&1`,
    `node --print=1 shape.js ${mine} 2>&1`,
    `python3 -c 'print(1)' ${mine} 2>&1`,
  ]) denied(command);
});

test('ownread control: flag that loads another file, transcript stays denied', () => {
  for (const command of [
    `node -r ${mine} shape.js 2>&1`,
    `node -r ./pre.js shape.js ${mine} 2>&1`,
    `node -r shape.js ${mine} 2>&1`,
    `node --require ./pre.js shape.js ${mine} 2>&1`,
    `node --require=./pre.js shape.js ${mine} 2>&1`,
    `node --import=./pre.js shape.js ${mine} 2>&1`,
    `python3 -m shape ${mine} 2>&1`,
  ]) denied(command);
});

test('ownread control: unknown flag, transcript stays denied', () => {
  for (const command of [
    `node -I shape.js ${mine} 2>&1 | head -c 6000`,
    `node --unknown shape.js ${mine} 2>&1`,
    `node --title shape.js ${mine} 2>&1`,
    `node --no-deprecation shape.js ${mine} 2>&1`,
  ]) denied(command);
});

test('ownread: a path wrapped in one pair of quotes is still data', () => {
  allowed(`node ${FLAG} shape.js "${mine}" 2>&1`);
  allowed(`node ${FLAG} 'shape.js' '${mine}' 2>&1`);
});

test('ownread control: words the shell reads differently stay denied', () => {
  for (const name of ["''linked.js", "''--eval=1+global.js", '[l]inked.js', '{a,shape}.js', 'a b.js']) put(path.join(cwd, name), '\n');
  for (const command of [
    `node ${FLAG} ''linked.js ${mine} 2>&1`,
    `node ${FLAG} ''--eval=1+global.js ${mine} 2>&1`,
    `node ${FLAG} [l]inked.js ${mine} 2>&1`,
    `node ${FLAG} {a,shape}.js ${mine} 2>&1`,
    `node ${FLAG} a b.js ${mine} 2>&1`,
    `node ${FLAG} shape.js < ''${mine} ${mine} 2>&1`,
    `node ${FLAG} shape.js < ${own}/[o]ne.jsonl ${mine} 2>&1`,
    `node ${FLAG} shape.js < ${own}/one\\.jsonl ${mine} 2>&1`,
  ]) denied(command);
});
test('ownread control: only plain words qualify', () => {
  const far = path.join(temp, 'far');
  put(path.join(far, 'linked.js'), '\n');
  fs.mkdirSync(path.join(far, 'inner'), { recursive: true });
  fs.symlinkSync(path.join(far, 'inner'), path.join(cwd, 'd'));
  for (const name of ['@(linked).js', 'a=b.js']) put(path.join(cwd, name), '\n');
  for (const command of [
    `node ${FLAG} @(linked).js ${mine} 2>&1`,
    `set -k; node ${FLAG} a=b.js ${mine} 2>&1`,
    `node ${FLAG} shape.js a=b ${mine} 2>&1`,
    `node ${FLAG} d/../linked.js ${mine} 2>&1`,
  ]) denied(command);
});
test('ownread: dispatch-author is not read as a config read', () => {
  // The real script builds its option arrays at run time; only the decision is called here.
  const repo = path.resolve(__dirname, '..');
  const decide = (command) => {
    const keys = { ...env, CLAUDE_PROJECT_DIR: repo, CLAUDE_CONFIG_DIR: profile };
    const old = Object.fromEntries(Object.keys(keys).map((k) => [k, process.env[k]]));
    Object.assign(process.env, keys);
    try { return handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo }); }
    finally { for (const k of Object.keys(keys)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
  };
  assert.equal(decide('bash scripts/dispatch-author.sh --help'), null);
  assert.equal(decide('bash scripts/dispatch-author.sh --runner codex --model m --prompt-file x'), null);
});
test('ownread control: scripts that read the config dir stay denied', () => {
  // The same words typed by the user stay on the stricter assigned-value check.
  denied(`D=$HOME/${DOT}/settings.json; A=("$D"); node shape.js "\${A[@]}"`);
  // A script that really reads the config dir is still denied.
  put(path.join(cwd, 'reads.sh'), `node shape.js ${settings}\n`);
  denied('bash reads.sh');
  put(path.join(cwd, 'cats.sh'), `cat "$HOME/${DOT}/settings.json"\n`);
  denied('bash cats.sh');
});

// 2026-12-29：預設設定根（<HOME>/.claude，受保護）下，本席對話檔接 2>&1 被當成寫入而擋。
// 上面的帳號池目錄不在 .claude 底下，測不到這條。
const def = path.join(home, DOT);
const defOwn = put(path.join(def, 'projects', ownHash, 'one.jsonl'), PAYLOAD);
const defOther = put(path.join(def, 'projects', '-other', 'two.jsonl'), PAYLOAD);
put(path.join(cwd, 'waste.py'), 'import sys\nprint(len(sys.argv))\n');
const out = path.join(temp, 'out');
const piped = (target) => `python3 -I ${path.join(cwd, 'waste.py')} ${target} --subs --out ${out} 2>&1 | tail -5 | cut -c1-300`;

test('ownread default config: own transcript with 2>&1, with and without nice', () => {
  for (const command of [piped(defOwn), `nice ${piped(defOwn)}`, `nice -n 10 ${piped(defOwn)}`]) allowed(command, def);
});

test('ownread default config control: other project, writes and logins stay denied', () => {
  for (const target of [defOther, settings, secrets, path.join(def, '.credentials.json')]) denied(`nice ${piped(target)}`, def);
  denied(`nice ${piped(defOwn)} > ${defOwn}`, def);
  denied(`nice python3 -I waste.py ${defOwn} 2>&1 >> ${defOwn}`, def);
  denied(`nice python3 -I waste.py ${defOwn} --out ${defOwn} 2>&1`, def);
  denied(`nice python3 -I waste.py ${defOwn} ${settings} 2>&1`, def);
  denied(`nice python3 -I ${defOwn} 2>&1`, def);
});
