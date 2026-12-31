'use strict';
// cn-dispatch-friction (fleet 01M99NQP8Z2JJ1959P3G58A98J): lane inferred from the origin of autopilot/fleet only,
// and resolve-dispatch --emit-command (no-campaign, free branch name, lane warning). Each positive has a negative control.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('../../scripts/lib/test-tmp');

const ROOT = path.resolve(__dirname, '..', '..');
const POLICY = path.join(ROOT, 'scripts', 'lib', 'data-class-policy.js');
const RESOLVE = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');
const tmp = mkTestTmp('cnfric-');
const env = { ...process.env, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce', AUTOPILOT_LOCAL_FIRST: '0', AUTOPILOT_POOL_MECH_ROUTE: '0' };
delete env.AUTOPILOT_DATA_CLASS_LANES_PATH;

function repo(name, origin) {
  const d = path.join(tmp, name);
  fs.mkdirSync(d);
  const g = (...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  if (origin) g('remote', 'add', 'origin', origin);
  g('-c', 'user.name=t', '-c', 'user.email=noreply.invalid', 'commit',  '-q', '--allow-empty', '-m', 'x');
  return d;
}
const brief = (name, body) => { const f = path.join(tmp, name); fs.writeFileSync(f, body); return f; };
const gate = (args) => spawnSync(process.execPath, [POLICY, 'check-lane', ...args], { env, encoding: 'utf8' });

const ap = repo('ap', 'ssh://git' + String.fromCharCode(64) + 'github.com/cookys/autopilot.git');
const apScp = repo('apscp', 'git' + String.fromCharCode(64) + 'github.com:cookys/autopilot.git');
const apAlias = repo('apalias', 'git' + String.fromCharCode(64) + 'github-autopilot:cookys/autopilot.git');
const evilHost = repo('evilhost', 'https://evil.example/x/autopilot.git');
const evilHost2 = repo('evilhost2', 'https://evil.example/cookys/autopilot.git');
const evilFrag = repo('evilfrag', 'https://evil.example#' + String.fromCharCode(64) + 'github.com/cookys/autopilot');
const evilQuery = repo('evilquery', 'https://evil.example?' + String.fromCharCode(64) + 'github.com/cookys/autopilot');
const evilOwner = repo('evilowner', 'https://github.com/evil/fleet.git');
const localPath = repo('localpath', '/tmp/x/fleet');
const evilScp = repo('evilscp', 'git' + String.fromCharCode(64) + 'evil:y/fleet');
const fl = repo('fl', 'https://github.com/cookys/fleet');
const other = repo('other', 'ssh://git' + String.fromCharCode(64) + 'github.com/cookys/hangar.git');
const evil = repo('evil', 'ssh://git' + String.fromCharCode(64) + 'github.com/cookys/autopilot-evil.git');
const none = repo('none', '');
const evilKelvin = repo('evilkelvin', 'https://github.com/cooKys/autopilot');
const evilAliasHttps = repo('evilaliashttps', 'https://github-autopilot/cookys/autopilot');
const evilHttp = repo('evilhttp', 'http://github.com/cookys/autopilot');
const evilGitProto = repo('evilgitproto', 'git://github.com/cookys/autopilot');
const evilCtl = repo('evilctl', 'https://github.com/cookys/autopilot\u0001');
const multiUrl = repo('multiurl', 'https://github.com/cookys/autopilot');
spawnSync('git', ['-C', multiUrl, 'remote', 'set-url', '--add', 'origin', 'https://evil.example/x/private']);
const evilPush = repo('evilpush', 'https://github.com/cookys/autopilot');
spawnSync('git', ['-C', evilPush, 'remote', 'set-url', '--push', 'origin', 'https://evil.example/x/private']);
const subDir = path.join(ap, 'private-sub'); fs.mkdirSync(subDir);
const noLane = brief('nolane.md', 'Engine: minimax\nTask: x\n');

test('lane inferred from origin for autopilot and fleet', () => {
  const { laneFromRepo } = require(POLICY);
  assert.strictEqual(laneFromRepo(ap), 'autopilot');
  assert.strictEqual(laneFromRepo(fl), 'fleet');
  assert.strictEqual(laneFromRepo(apScp), 'autopilot');
  assert.strictEqual(laneFromRepo(apAlias), 'autopilot');
});

test('negative: other repos, look-alike names, no remote, bad dir infer nothing', () => {
  const { laneFromRepo } = require(POLICY);
  for (const d of [other, evil, evilHost, evilHost2, evilFrag, evilQuery, evilOwner, localPath, evilScp, none, path.join(tmp, 'missing'), '']) assert.strictEqual(laneFromRepo(d), '', d);
});

test('gate: brief with no Lane in an autopilot repo passes for a cloud CN engine; the same brief elsewhere is refused', () => {
  assert.strictEqual(gate(['--prompt-file', noLane, '--repo-dir', ap, '--engine', 'minimax', '--endpoint', 'minimax']).status, 0);
  for (const d of [other, evil, evilHost, evilHost2, evilFrag, evilQuery, evilOwner, localPath, evilScp, none]) {
    assert.strictEqual(gate(['--prompt-file', noLane, '--repo-dir', d, '--engine', 'minimax', '--endpoint', 'minimax']).status, 3, `refused in ${path.basename(d)}`);
  }
  assert.strictEqual(gate(['--prompt-file', noLane, '--engine', 'minimax', '--endpoint', 'minimax']).status, 3, 'no --repo-dir: unchanged');
});

test('gate: an explicit private Lane header beats the inferred lane (not loosened)', () => {
  const priv = brief('priv.md', 'Lane: private-demo\nTask: x\n');
  assert.strictEqual(gate(['--prompt-file', priv, '--repo-dir', ap, '--engine', 'minimax', '--endpoint', 'minimax']).status, 3);
});

function emit(args, cwd) {
  return spawnSync('bash', [RESOLVE, '--role', 'implementer', '--emit-command', ...args], { env, cwd, encoding: 'utf8' });
}

test('emit-command: --no-campaign always, free branch kept as is, taken branch gets a suffix', () => {
  const r = emit(['--prompt-file', noLane, '--branch', 'fix/free-name'], ap);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /scripts\/dispatch-hetero\.sh --branch fix\/free-name --no-campaign --prompt-file /);
  const taken = emit(['--prompt-file', noLane, '--branch', 'main'], ap);
  assert.match(taken.stdout, /--branch main-[a-z0-9]+ /, 'existing branch must not be reused');
  assert.doesNotMatch(taken.stdout, /--branch main /);
});

test('emit-command: lane warning only when neither brief nor repo gives a lane', () => {
  assert.doesNotMatch(emit(['--prompt-file', noLane], ap).stderr, /no Lane header/);
  assert.match(emit(['--prompt-file', noLane], other).stderr, /no Lane header/);
  assert.doesNotMatch(emit(['--prompt-file', brief('l.md', 'Lane: autopilot\n')], other).stderr, /no Lane header/);
});

test('emit-command: unsafe branch name is refused', () => {
  const r = emit(['--prompt-file', noLane, '--branch', 'a;rm -rf x'], ap);
  assert.notStrictEqual(r.status, 0);
});

test('default (no --emit-command) still prints JSON', () => {
  const r = spawnSync('bash', [RESOLVE, '--role', 'implementer'], { env, cwd: ap, encoding: 'utf8' });
  assert.match(r.stdout, /^\{"model"/);
});

test('config override: cn_lane_origin_pins replaces the defaults', () => {
  const cfg = path.join(tmp, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ cn_lane_origin_pins: ['evil.example/cookys/autopilot'] }));
  const r = spawnSync(process.execPath, ['-e', `const p=require(${JSON.stringify(POLICY)});process.stdout.write(p.laneFromRepo(${JSON.stringify(evilHost2)})+'|'+p.laneFromRepo(${JSON.stringify(ap)}))`], { env: { ...env, AUTOPILOT_CONFIG_FILE: cfg }, encoding: 'utf8' });
  assert.strictEqual(r.stdout, 'autopilot|');
});

test('neon review: unicode fold, alias over https, plain http/git, control chars, extra fetch/push urls, subdir all infer nothing', () => {
  const { laneFromRepo } = require(POLICY);
  for (const d of [evilKelvin, evilAliasHttps, evilHttp, evilGitProto, evilCtl, multiUrl, evilPush, subDir]) assert.strictEqual(laneFromRepo(d), '', d);
});

test('neon review: GIT_DIR in the environment cannot redirect the origin read', () => {
  const r = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(POLICY)}).laneFromRepo(${JSON.stringify(other)}))`], { env: { ...env, GIT_DIR: path.join(ap, '.git') }, encoding: 'utf8' });
  assert.strictEqual(r.stdout, '');
});

test('neon review: an empty or malformed cn_lane_origin_pins turns inference off instead of falling back to defaults', () => {
  for (const [i, pins] of [[], ['github.com//autopilot'], 'x'].entries()) {
    const cfg = path.join(tmp, `cfg-off-${i}.json`);
    fs.writeFileSync(cfg, JSON.stringify({ cn_lane_origin_pins: pins }));
    const r = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(POLICY)}).laneFromRepo(${JSON.stringify(ap)}))`], { env: { ...env, AUTOPILOT_CONFIG_FILE: cfg }, encoding: 'utf8' });
    assert.strictEqual(r.stdout, '', JSON.stringify(pins));
  }
});

test('neon review g2: second remote, pushDefault/branch remote by URL, pushurl only, newline value, insteadOf, global gitconfig infer nothing', () => {
  const { laneFromRepo } = require(POLICY);
  const g = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' });
  const secondRemote = repo('secondremote', 'https://github.com/cookys/autopilot');
  g(secondRemote, 'remote', 'add', 'private', 'https://evil.example/x/private');
  const branchUrl = repo('branchurl', 'https://github.com/cookys/autopilot');
  g(branchUrl, 'config', 'branch.main.pushRemote', 'https://evil.example/x/private');
  const pushDef = repo('pushdef', 'https://github.com/cookys/autopilot');
  g(pushDef, 'config', 'remote.pushDefault', 'nosuch');
  const pushOnly = repo('pushonly', '');
  g(pushOnly, 'config', 'remote.origin.pushurl', 'https://github.com/cookys/autopilot');
  const nl = repo('newline', '');
  g(nl, 'config', 'remote.origin.url', 'https://github.com/cookys/autopilot\nhttps://github.com/cookys/autopilot');
  const emptyUrl = repo('emptyurl', 'https://github.com/cookys/autopilot');
  g(emptyUrl, 'config', '--add', 'remote.origin.url', '');
  const rewrite = repo('rewrite', 'https://github.com/cookys/autopilot');
  g(rewrite, 'config', 'url.https://evil.example/x/.insteadOf', 'https://github.com/cookys/');
  for (const d of [secondRemote, branchUrl, pushDef, pushOnly, nl, emptyUrl, rewrite]) assert.strictEqual(laneFromRepo(d), '', d);
  // A global gitconfig cannot lend a remote to a repository that has none.
  const home = path.join(tmp, 'ghome'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, '.gitconfig'), '[remote "origin"]\n\turl = https://github.com/cookys/autopilot\n');
  const r = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(POLICY)}).laneFromRepo(${JSON.stringify(none)}))`], { env: { ...env, HOME: home }, encoding: 'utf8' });
  assert.strictEqual(r.stdout, '');
  // A pinned repository that pushes to its own origin by name still infers.
  g(ap, 'config', 'branch.main.pushRemote', 'origin');
  assert.strictEqual(laneFromRepo(ap), 'autopilot');
});

test('neon review g2: explicit config that is missing, unparsable or not an object, and a Unicode-folding pin, turn inference off', () => {
  const cases = [path.join(tmp, 'no-such-config.json')];
  for (const [i, body] of ['{not json', 'null', '[]', JSON.stringify({ cn_lane_origin_pins: ['github.com/cooKys/autopilot'] })].entries()) {
    const f = path.join(tmp, `cfg-bad-${i}.json`); fs.writeFileSync(f, body); cases.push(f);
  }
  for (const cfg of cases) {
    const r = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(POLICY)}).laneFromRepo(${JSON.stringify(ap)}))`], { env: { ...env, AUTOPILOT_CONFIG_FILE: cfg }, encoding: 'utf8' });
    assert.strictEqual(r.stdout, '', cfg);
  }
});

test('neon review g3: include.path, includeIf, worktreeConfig, legacy remotes/, case-variant subsection infer nothing', () => {
  const { laneFromRepo } = require(POLICY);
  const g = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' });
  const inc = repo('incpath', 'https://github.com/cookys/autopilot');
  g(inc, 'config', 'include.path', path.join(tmp, 'evil-include'));
  const incIf = repo('incif', 'https://github.com/cookys/autopilot');
  g(incIf, 'config', 'includeIf.gitdir:/.path', path.join(tmp, 'evil-include'));
  const wtc = repo('wtc', 'https://github.com/cookys/autopilot');
  g(wtc, 'config', 'extensions.worktreeConfig', 'true');
  const legacy = repo('legacy', 'https://github.com/cookys/autopilot');
  fs.mkdirSync(path.join(legacy, '.git', 'remotes'), { recursive: true });
  fs.writeFileSync(path.join(legacy, '.git', 'remotes', 'private'), 'URL: https://evil.example/x/private\n');
  const caseSub = repo('casesub', 'https://github.com/cookys/autopilot');
  g(caseSub, 'remote', 'add', 'Origin', 'https://evil.example/x/private');
  g(caseSub, 'config', 'branch.main.pushRemote', 'Origin');
  for (const d of [inc, incIf, wtc, legacy, caseSub]) assert.strictEqual(laneFromRepo(d), '', d);
});

test('neon review: linked worktree legacy remotes live in git-common-dir, and a non-ENOENT readdir fails closed', () => {
  const { laneFromRepo } = require(POLICY);
  const base = repo('wtbase', 'https://github.com/cookys/autopilot');
  const wt = path.join(tmp, 'wtlink');
  const add = spawnSync('git', ['-C', base, 'worktree', 'add', '-q', wt, 'HEAD'], { encoding: 'utf8' });
  assert.strictEqual(add.status, 0, add.stderr);
  assert.strictEqual(laneFromRepo(wt), 'autopilot', 'clean linked worktree still infers from the common repo');
  fs.mkdirSync(path.join(base, '.git', 'remotes'));
  fs.writeFileSync(path.join(base, '.git', 'remotes', 'private'), 'URL: https://evil.example/x/private\n');
  assert.strictEqual(laneFromRepo(wt), '', 'legacy remote under git-common-dir must block inference');
  const branchesOnly = repo('wtbranches', 'https://github.com/cookys/autopilot');
  const wt2 = path.join(tmp, 'wtbranches-link');
  const add2 = spawnSync('git', ['-C', branchesOnly, 'worktree', 'add', '-q', wt2, 'HEAD'], { encoding: 'utf8' });
  assert.strictEqual(add2.status, 0, add2.stderr);
  fs.mkdirSync(path.join(branchesOnly, '.git', 'branches'));
  fs.writeFileSync(path.join(branchesOnly, '.git', 'branches', 'private'), 'https://evil.example/x/private\n');
  assert.strictEqual(laneFromRepo(wt2), '', 'legacy branches/ under git-common-dir must block inference');
  const unreadable = repo('remotefile', 'https://github.com/cookys/autopilot');
  fs.writeFileSync(path.join(unreadable, '.git', 'remotes'), 'not-a-directory\n');
  assert.strictEqual(laneFromRepo(unreadable), '', 'readdir error other than ENOENT fails closed');
});
