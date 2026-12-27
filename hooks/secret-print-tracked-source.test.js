'use strict';
// secret-print: a key word in a search pattern is not a printed value when the search reads version-controlled code.
// All files are fake. Cases 1 and 3 are reconstructions of the reported commands. GUARD_TREE points the same
// cases at another checkout (the previous release) to compare verdicts.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tree = path.resolve(process.env.GUARD_TREE || path.join(__dirname, '..'));
const { detectSecretPrint } = require(path.join(tree, 'scripts/lib/bash-launch-rules.js'));

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spts-'));
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, stdio: 'ignore' });
const put = (rel) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), 'fake\n');
};
git('init', '-q');
['web/app/lib/cls_session.php', 'web/app/lib/config.php', 'web/app/lib/database.php', 'web/index.php', 'hooks/hooks.json',
  'hooks/gate-modes.json', 'hooks/settings.json', 'hooks/credentials.json', 'hooks/auth.json', 'hooks/.mcp.json', 'config.json',
  'data/users.json', 'server/src/login.c', 'scripts/mask-secrets.py', '.env', 'server.key', 'config.ini', 'db.yaml'].forEach(put);
fs.symlinkSync('../.env', path.join(repo, 'hooks/link.json'));
git('add', '-A', '-f');
git('commit', '-qm', 'fixture');
['hooks/untracked.json', 'server.log', 'ledger-1.tsv'].forEach(put);
process.chdir(repo);
test.after(() => { process.chdir(os.tmpdir()); fs.rmSync(repo, { recursive: true, force: true }); });

const deny = (cmd) => !!detectSecretPrint(cmd, { cwd: repo, strict: true });
const M = 'python3 -I scripts/mask-secrets.py';
const WORDS = 'password|secret|key|token';
const row1 = (f) => `git show HEAD:${f} | grep -nE 'function |SELECT|password|md5|hash' | ${M}`;
const row3 = (f) => `cat ledger-1.tsv | ${M}; grep -E 'fee|cut' ${f} | grep -vE '${WORDS}' | ${M}; git grep -n company | ${M}`;
const row5 = (spec) => `R=${repo}; M=$R/scripts/mask-secrets.py; git -C $R grep -n -A40 "^int ai_login" HEAD -- ${spec} | sed 's/^HEAD:server.//' | /usr/bin/grep -i "password\\|pass\\|md5\\|login" | cut -c1-200 | python3 -I $M`;
const recon1 = (f) => `ls hooks; grep -n "claude-home-read\\|secret-print" ${f}`;
const recon2 = (f) => `cd ${repo} && grep -nE "claude-home-read|secret-print|fleet-hook-run" ${f} | cut -c1-260; cat hooks/gate-modes.json | head -30`;

const ALLOW = [
  ['row1 reconstruction', row1('web/app/lib/cls_session.php')],
  ['row3 reconstruction', row3('server.log')],
  ['row5', row5('server/src')],
  ['recon1', recon1('hooks/hooks.json')],
  ['recon2', recon2('hooks/hooks.json')],
  ['tracked php in a code dir', "grep -n password web/app/lib/cls_session.php"],
];
for (const [name, cmd] of ALLOW) test(`allow: ${name}`, () => assert.strictEqual(deny(cmd), false, cmd));

const BLOCK = [];
for (const f of ['.env', 'hooks/auth.json', 'hooks/credentials.json', 'server.key', 'web/app/lib/config.php', 'web/app/lib/database.php']) {
  BLOCK.push(row1(f), recon1(f), recon2(f));
  BLOCK.push(`grep -nE '${WORDS}' ${f}`);
}
for (const f of ['.env', 'hooks/auth.json', 'server.key']) BLOCK.push(row3(f), row5(f));
for (const f of ['config.json', 'data/users.json', 'hooks/settings.json', 'hooks/.mcp.json', 'hooks/untracked.json',
  'hooks/link.json', 'web/index.php', 'config.ini', 'db.yaml', 'hooks/*.json', '"$F"', 'hooks/hooks.json .env', 'hooks/hooks.json config.ini']) {
  BLOCK.push(`grep -n password ${f}`);
}
BLOCK.push(
  'systemctl cat some.service',
  'systemctl --user cat some.service | grep -v password',
  'printenv | grep -v TOKEN',
  'cat .env | grep -v password',
  'grep -v password .env',
  'grep -v password < .env',
  'grep -v password config.ini',
  'grep -rv password .',
  'some-tool | grep -v password config.ini',
  'some-tool | grep password',
  "cat server.log | sed 's/a/b/' | grep password",
  "git ls-files | sed 's/a/b/' config.ini | grep password",
  'echo x; git show HEAD:.env | grep -n password',
  'git show HEAD:web/app/lib/config.php | grep -n password',
  'git show HEAD:config.json | grep -n password',
);
for (const cmd of BLOCK) test(`block: ${cmd.replace(repo, '<repo>')}`, () => assert.strictEqual(deny(cmd), true, cmd));
