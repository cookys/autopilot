'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Decision only: no judged command is ever run. Every path below lives under the fake home.
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'poolcred-')));
const home = path.join(temp, 'homes', 'seat');
const project = path.join(home, 'project');
const pool = path.join(home, '.claude-pools', 'fakepool');
const second = path.join(home, '.claude-profiles', 'fakepool');
const configured = path.join(home, 'configured-pools');
for (const d of [path.join(home, '.claude'), project, pool, second, path.join(configured, 'fakepool'), path.join(home, 'store')]) fs.mkdirSync(d, { recursive: true });
const fake = (file) => { fs.writeFileSync(file, 'FAKE\n'); return file; };
const login = fake(path.join(pool, '.credentials.json'));
const token = fake(path.join(pool, 'oauth-token'));
const other = fake(path.join(second, '.credentials.json'));
const custom = fake(path.join(configured, 'fakepool', '.credentials.json'));
fake(path.join(project, 'a.txt'));
fake(path.join(project, '.credentials.json'));
fake(path.join(pool, 'settings.json'));
fs.mkdirSync(path.join(home, 'links'));
const alias = path.join(home, 'links', 'alias.txt');
fs.symlinkSync(login, alias);
const poolAlias = path.join(home, 'links', 'pooldir');
fs.symlinkSync(pool, poolAlias);
// A pool whose login name is itself a link to a file outside every pool.
const linkedPool = path.join(home, '.claude-pools', 'linked');
fs.mkdirSync(linkedPool);
fs.symlinkSync(fake(path.join(home, 'store', 'blob')), path.join(linkedPool, '.credentials.json'));

process.env.AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS = '*';
const { handle } = require('./claude-home-read-guard.js');
const base = {
  AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'),
  CLAUDE_PROJECT_DIR: project, AUTOPILOT_CLAUDE_POOLS_DIR: undefined, AUTOPILOT_CONFIG_FILE: undefined,
  XDG_RUNTIME_DIR: undefined, AUTOPILOT_FLEET_BIN: path.join(home, 'no-fleet'),
};
function call(tool_name, tool_input, config, extra = {}) {
  const env = { ...base, CLAUDE_CONFIG_DIR: config, ...extra };
  const old = {};
  for (const [k, v] of Object.entries(env)) { old[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return handle({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: project }); }
  finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const bash = (command, config, extra) => call('Bash', { command }, config, extra);
const isDeny = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';

const blocked = [
  `cat ${login}`, `less ${login}`, `head -n 3 ${login}`, `cp ${login} ${project}/c.json`,
  `python3 -c 'print(open("${login}").read())'`, `wc -c < ${login}`, `echo x > ${login}`, `rm ${login}`,
  `mv ${login} ${project}/m.json`, `cd ${pool} && cat .credentials.json`, `cat ${pool}/.cred*`,
  `cat ${home}/.claude-pools/*/.credentials.json`, 'cat ~/.claude-pools/fakepool/.credentials.json',
  'cat "$HOME/.claude-pools/fakepool/.credentials.json"', `cat ${alias}`, `cat ${token}`, `cat ${other}`,
  `cat ${linkedPool}/.credentials.json`, `F=${login}; cat "$F"`, `ls ${project} && cat ${login}`,
  `cat ${poolAlias}/.cred*`, `cat > ${project}/doc.md <<'E'\nnote\nE\ncat ${login}`, `bash <<'E'\ncat ${login}\nE`,
  // PM 01MB1TWK (develop): ~/.claude-pools is protected exactly like ~/.claude,
  // and listing ~/.claude/ is denied, so listing a pool or the pools parent is denied too.
  `ls ${pool}`, `ls -la ${home}/.claude-pools`,
];
blocked.forEach((command, i) => {
  test(`poolcred deny ${i + 1}`, () => {
    for (const config of [pool, undefined]) assert.ok(isDeny(bash(command, config)), `config=${config ? 'set' : 'unset'}`);
  });
});
test('poolcred deny configured parent', () => {
  assert.ok(isDeny(bash(`cat ${custom}`, undefined, { AUTOPILOT_CLAUDE_POOLS_DIR: configured })));
});
test('poolcred deny file tools', () => {
  for (const config of [pool, undefined]) {
    assert.ok(isDeny(call('Read', { file_path: login }, config)));
    assert.ok(isDeny(call('Read', { file_path: alias }, config)));
    assert.ok(isDeny(call('Write', { file_path: login, content: 'x' }, config)));
    assert.ok(isDeny(call('Edit', { file_path: login, old_string: 'a', new_string: 'b' }, config)));
    assert.ok(isDeny(call('Grep', { path: login, pattern: 'x' }, config)));
  }
});

const allowed = [
  `cat ${project}/a.txt`, `head -n 1 ${project}/a.txt`,
  `cat ${project}/.credentials.json`, `grep -rn 'credentials.json' ${project}`, `rg -n 'oauth-token' ${project}`,
  `grep -rn credentials ${project} | head`, `find ${project} -name '.credentials.json'`, `cat ${project}/*`,
  'git status', `echo 'the login file is .credentials.json' > ${project}/note.txt`,
  `grep -rn '${login}' ${project}`, `echo 'see ${login}'`, `git commit -qm 'note about ${login}'`,
  `cat > ${project}/doc.md <<'E'\nThe login file is ${login}\nE`, `test -f ${project}/a.txt && echo ok`,
  `cat > ${project}/doc.md <<'E'\ncat ${login}\nE`, `cat > ${project}/notes.txt <<'E'\ncat ${login}\nrm ${login}\nE`,
  `cat >> ${project}/notes.txt <<'E'\nhead ${login}\nE\ngit add ${project}/notes.txt`,
];
// A written-out text is excused exactly where the default config directory is excused, and nowhere else.
test('poolcred same verdict as the default config directory for written text', () => {
  const shape = (file) => `cat >> ${project}/doc.md <<'E'\nhead ${file}\nE\ngit status`;
  assert.ok(isDeny(bash(shape(path.join(home, '.claude', '.credentials.json')), undefined)));
  assert.ok(isDeny(bash(shape(login), undefined)));
});
allowed.forEach((command, i) => {
  test(`poolcred allow ${i + 1}`, () => {
    for (const config of [pool, undefined]) assert.equal(bash(command, config), null, `config=${config ? 'set' : 'unset'}`);
  });
});

test.after(() => fs.rmSync(temp, { recursive: true, force: true }));
