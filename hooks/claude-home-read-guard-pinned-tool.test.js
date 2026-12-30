'use strict';
// 01MB2472W6PVGZTNSCJP9RABNF（PM 01MB29CG97G02P4TV0D8AETQSR）：pinned 工具只認已發布版的內容。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-guard-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));
const home = path.join(temp, 'homes', 'seat');
const cwd = path.join(temp, 'project');
const DOT = '.claude';
const TOOL = 'global-rules-deploy.sh';
const BODY = `#!/bin/bash\nsource "$(dirname "$0")/lib/scratch.sh"\ncp new ~/${DOT}/settings.json\n`;
const LIB = `cat ~/${DOT}/settings.json\n`;
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

put(path.join(home, DOT, 'settings.json'), '{}');
fs.mkdirSync(cwd, { recursive: true });
const rules = put(path.join(cwd, 'specs', 'global-claude.md'), `cat ~/${DOT}/settings.json\n`);
function tree(name, body = BODY, lib = LIB, parent = 'hangar') {
  const bin = path.join(temp, name, parent, 'bin');
  put(path.join(bin, 'lib', 'scratch.sh'), lib);
  return put(path.join(bin, TOOL), body);
}
// The guard is staged with its own pin list, so the fixture's fingerprint stands in for the published one.
const stage = path.join(temp, 'hooks');
fs.cpSync(__dirname, stage, { recursive: true, filter: (f) => !/\.test\.js$|[\\/]tests$|node_modules/.test(f) });
put(path.join(stage, 'lib', 'seat-tool-allowlist.json'), JSON.stringify({ tools: [], pinned: { [TOOL]: { [TOOL]: sha(BODY), 'lib/scratch.sh': sha(LIB) } } }));
Object.assign(process.env, { HOME: home, AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), CLAUDE_PROJECT_DIR: cwd });
delete process.env.CLAUDE_CONFIG_DIR;
const { handle } = require(path.join(stage, 'claude-home-read-guard.js'));
const denied = (command, at = cwd) => {
  const r = handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: at });
  return Boolean(r && /deny|block/.test(JSON.stringify(r)));
};

const args = `--apply --rules ${rules} --authority ${rules} local:seat`;
const good = tree('good');
test('published content is allowed, called directly or through bash', () => {
  assert.equal(denied(`bash ${good} ${args}`), false);
  assert.equal(denied(`${good} ${args}`), false);
});
test('one changed character is denied', () => assert.equal(denied(`bash ${tree('edited', BODY.replace('new', 'nex'))} ${args}`), true));
test('a changed sourced file is denied', () => assert.equal(denied(`bash ${tree('lib', BODY, `${LIB}#`)} ${args}`), true));
test('a same-name copy outside hangar/bin is denied', () => assert.equal(denied(`bash ${tree('copy', BODY, LIB, 'other')} ${args}`), true));
test('environment seams and rewriting before the run are denied', () => {
  assert.equal(denied(`GRD_LOCAL_BASH=/tmp/x bash ${good} ${args}`), true);
  assert.equal(denied(`BASH_ENV=/tmp/x bash ${good} ${args}`), true);
  assert.equal(denied(`sed -i s/new/nex/ ${good}; bash ${good} ${args}`), true);
});
test('anything that could swap a sourced lib before the run is denied', () => {
  const lib = path.join(path.dirname(good), 'lib', 'scratch.sh');
  assert.equal(denied(`cp ${rules} ${lib}; bash ${good} ${args}`), true);
  assert.equal(denied(`cp ${rules} ${lib} && bash ${good} ${args}`), true);
  assert.equal(denied(`cp ${rules} ${lib}\nbash ${good} ${args}`), true);
  assert.equal(denied(`bash ${good} ${args} > ${lib}`), true);
  assert.equal(denied(`bash ${good} ${args} $(cp ${rules} ${lib})`), true);
  assert.equal(denied(`cd ${cwd} && bash ${good} ${args} 2>&1 | tail -5`), false);
});
test('only one plain call of the tool is exempt', () => {
  const lib = path.dirname(good);
  assert.equal(denied(`printf x | tee ${lib}/global-rules-deploy.s? > /dev/null; bash ${good} ${args}`), true);
  for (const lead of ["env BASH_E''NV=/tmp/x", "env P''ATH=/tmp/x", 'env LD_PRELOAD=/tmp/x', 'FOO=1']) assert.equal(denied(`${lead} bash ${good} ${args}`), true, lead);
  assert.equal(denied(`bash ${good} ${args} & cp ${rules} ${lib}/lib/scratch.sh`), true);
  assert.equal(denied(`bash ${good} ${args} | tee ${lib}/lib/scratch.sh`), true);
  assert.equal(denied(`bash -c 'bash ${good} ${args}'`), true);
  process.env.BASH_ENV = '/tmp/x';
  try { assert.equal(denied(`bash ${good} ${args}`), true); } finally { delete process.env.BASH_ENV; }
  assert.equal(denied(`bash ${good} --rules "${rules}" local:seat`), false);
});
test('arguments are still judged', () => {
  for (const flag of ['--rules', '--authority']) for (const f of ['settings.json', '.credentials.json']) {
    for (const lead of ['', 'bash ']) assert.equal(denied(`${lead}${good} --apply ${flag} ~/${DOT}/${f} local:seat`), true, `${lead}${flag} ${f}`);
    assert.equal(denied(`bash ${good} --apply ${flag}=${home}/${DOT}/${f} local:seat`), true, `${flag}=${f}`);
  }
});
test('a link to the tool, its folder or a lib is not the tool', () => {
  const evil = path.join(temp, 'evil');
  put(path.join(evil, 'lib', 'scratch.sh'), `cat ~/${DOT}/settings.json\n`);
  fs.symlinkSync(good, path.join(evil, TOOL));
  assert.equal(denied(`bash ${evil}/${TOOL} ${args}`), true);
  fs.symlinkSync(path.dirname(good), path.join(temp, 'binlink'));
  assert.equal(denied(`bash ${temp}/binlink/${TOOL} ${args}`), true);
  const linked = tree('linked');
  const lib = path.join(path.dirname(linked), 'lib', 'scratch.sh');
  fs.renameSync(lib, `${lib}.real`);
  fs.symlinkSync(`${lib}.real`, lib);
  assert.equal(denied(`bash ${linked} ${args}`), true);
});
test('the path is compared as written: no .. through a link, relative only below the working directory', () => {
  const trap = path.join(temp, 'trap');
  fs.mkdirSync(path.join(trap, 'd1'), { recursive: true });
  put(path.join(trap, 'good', 'hangar', 'bin', 'lib', 'scratch.sh'), `cat ~/${DOT}/settings.json\n`);
  fs.symlinkSync(good, path.join(trap, 'good', 'hangar', 'bin', TOOL));
  fs.symlinkSync(path.join(trap, 'd1'), path.join(temp, 'L'));
  assert.equal(denied(`bash ${temp}/L/../good/hangar/bin/${TOOL} ${args}`), true);
  assert.equal(denied(`bash ${path.dirname(good)}/../bin/${TOOL} ${args}`), true);
  const hangar = path.dirname(path.dirname(good));
  assert.equal(denied(`bash bin/${TOOL} ${args}`, hangar), false);
  assert.equal(denied(`bash ./bin/${TOOL} ${args}`, hangar), false);
  assert.equal(denied(`bash bin/../bin/${TOOL} ${args}`, hangar), true);
});
test('a direct config read on the same line is still denied', () => assert.equal(denied(`bash ${good} ${args}; cat ~/${DOT}/settings.json`), true));
