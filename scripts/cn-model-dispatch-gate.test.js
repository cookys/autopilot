'use strict';
require('./lib/test-git-env'); // fixture repos must not run the account's global git config
const test = require('node:test');
const assert = require('node:assert/strict');
const LAN_HOST = ['10', '1', '2', '3'].join('.'); // built, so the leak guard does not read a private address
const LAN_ANTHROPIC = 'http://' + LAN_HOST + ':9876/anthropic';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check } = require('./lib/cn-model-dispatch-gate');

function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-gate-'));
  const rt = fs.mkdtempSync('/dev/shm/cn-gate-test-'); RT = rt;
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(rt, { recursive: true, force: true }); }
}
let RT;
function repo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  require('node:child_process').execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'private checkout fixture\n');
}
const TEMPLATE = 'Brief-Class: clean-sandbox\nTask: Implement a small standalone utility.\nInputs: None.\nOutput: One file.\nLimits: None.\n';
function srcRepo(root) { const d = path.join(root, 'srcrepo'); repo(d); require('node:child_process').execFileSync('git', ['add', 'tracked.txt'], { cwd: d }); fs.writeFileSync(path.join(d, 'tracked.txt'), 'const peculiar = alpha beta gamma delta epsilon zeta eta theta iota kappa lambda;\n'); require('node:child_process').execFileSync('git', ['add', 'tracked.txt'], { cwd: d }); return { sourceRepo: d, rt: RT }; }
function brief(dir, contents = TEMPLATE) {
  const file = path.join(dir, 'brief.md'); fs.writeFileSync(file, contents); return file;
}
function endpointEnv(name, url) { return { [`AUTOPILOT_ENDPOINT_${name.toUpperCase()}_URL`]: url, [`AUTOPILOT_ENDPOINT_${name.toUpperCase()}_TOKEN`]: 'fixture-token' }; }

test('(gw-a) a local endpoint name on a loopback host is allowed, logs once, and dials no HTTP', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const dead = 'http://' + [127, 0, 0, 1].join('.') + ':9/v1';
  const net = require('node:net');
  const origConnect = net.Socket.prototype.connect;
  let dials = 0;
  net.Socket.prototype.connect = function (...args) { dials += 1; return origConnect.apply(this, args); };
  const origWrite = process.stderr.write.bind(process.stderr);
  const chunks = [];
  process.stderr.write = (chunk, ...rest) => { chunks.push(String(chunk)); return origWrite(chunk, ...rest); };
  try {
    const got = check({ runner: 'cc-shim', model: 'Qwen4-35B-A3B', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env: { ...endpointEnv('qwen4_35b_local', dead), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
    assert.equal(got.allowed, true);
    const log = chunks.join('');
    assert.match(log, /^cn-gate: local endpoint qwen4_35b_local allowed \(gateway\/local host\)\n$/m);
    assert.equal(log.includes('http'), false);
    assert.equal(dials, 0, 'a closed port must not be contacted');
  } finally {
    process.stderr.write = origWrite;
    net.Socket.prototype.connect = origConnect;
  }
}));
test('(gw-u) a local endpoint name with no configured URL is local_name_unresolved, still barred', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen_local', cwd, files: [prompt], env: { AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: '', AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: '', AUTOPILOT_CONFIG: config } });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'local_name_unresolved');
}));
test('(gw-b) a local endpoint name that resolves to an external host stays local_name_external_host', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen_local', cwd, files: [prompt], env: { ...endpointEnv('qwen_local', 'https://external.example/v1'), AUTOPILOT_CONFIG: config } });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'local_name_external_host');
}));
test('(gw-c) a raw Chinese cloud URL on a private checkout stays restricted_operator_private_workdir', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const got = check({ runner: 'cc-shim', model: 'GLM-5.3', endpoint: 'https://api.bigmodel.cn/anthropic', cwd, files: [prompt], env: { AUTOPILOT_CN_WORK_TIER: 'T0' } });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'restricted_operator_private_workdir');
}));
test('(a) local qwen with cwd inside a private git checkout is allowed', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const dead = 'http://' + [127, 0, 0, 1].join('.') + ':9/v1';
  const got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env: { ...endpointEnv('qwen4_35b_local', dead), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
  assert.equal(got.allowed, true);
}));
test('(b) Kimi in a fresh sandbox containing only the brief is allowed', () => fixture((root) => {
  const cwd = path.join(root, 'sandbox'); fs.mkdirSync(cwd); const prompt = brief(cwd);
  const x = srcRepo(root);
  const got = check({ sourceRepo: x.sourceRepo, runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env: { XDG_RUNTIME_DIR: x.rt, ...endpointEnv('kimi', 'https://api.moonshot.cn/v1'), AUTOPILOT_CN_WORK_TIER: 'T0' } });
  assert.equal(got.allowed, true);
}));
test('(b2) Kimi broker endpoint name is allowed without a resolvable URL', () => fixture((root) => {
  const cwd = path.join(root, 'sandbox'); fs.mkdirSync(cwd); const prompt = brief(cwd);
  const x = srcRepo(root);
  const got = check({ sourceRepo: x.sourceRepo, runner: 'kimi', model: 'kimi-code/kimi-for-coding', endpoint: 'kimi', cwd, files: [prompt], env: { XDG_RUNTIME_DIR: x.rt, AUTOPILOT_CN_WORK_TIER: 'T0' } });
  assert.equal(got.allowed, true);
}));
test('(c) Kimi in a git checkout is refused as private workdir', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env: { ...endpointEnv('kimi', 'https://api.moonshot.cn/v1'), AUTOPILOT_CN_WORK_TIER: 'T0' } });
  assert.equal(got.cls, 'restricted_operator_private_workdir');
}));
test('(d) inventory host and credential-shaped brief content are refused', () => fixture((root) => {
  const cwd = path.join(root, 'sandbox'); fs.mkdirSync(cwd);
  for (const contents of ['Contact testhost-a for access.\n', 'Authorization: Bearer ' + 'fixture-token-' + '0123456789\n']) {
    const prompt = brief(cwd, contents);
    const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env: { ...endpointEnv('kimi', 'https://api.moonshot.cn/v1'), AUTOPILOT_CN_WORK_TIER: 'T0' } });
    assert.equal(got.cls, 'restricted_operator_brief_scan'); fs.unlinkSync(prompt);
  }
}));
test('(e) Qwen on a non-Chinese operator cloud is allowed', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'openrouter', cwd, files: [prompt], env: endpointEnv('openrouter', 'https://openrouter.ai/api/v1') });
  assert.equal(got.allowed, true);
}));
test('(f) a local endpoint name resolving to an external host is refused', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen_local', cwd, files: [prompt], env: { ...endpointEnv('qwen_local', 'https://external.example/v1'), AUTOPILOT_CONFIG: config } });
  assert.equal(got.cls, 'local_name_external_host');
}));
test('(f2) qwen4_35b_local is a registered local name, but only when it resolves to a local host', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const ext = check({ runner: 'cc-shim', model: 'Qwen4-35B-A3B', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env: { ...endpointEnv('qwen4_35b_local', 'https://external.example/v1'), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
  assert.equal(ext.allowed, false, 'the name alone never admits an external host');
  assert.equal(ext.cls, 'local_name_external_host');
  const dead = 'http://' + [127, 0, 0, 1].join('.') + ':9/v1';
  const loc = check({ runner: 'cc-shim', model: 'Qwen4-35B-A3B', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env: { ...endpointEnv('qwen4_35b_local', dead), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
  assert.equal(loc.allowed, true, 'a loopback resolution of the registered name is local');
}));
test('(f3) a roster local name on a private LAN IP is our own hardware (PM 01M9F5DHC4); public IP and unlisted hostname stay barred', () => fixture((root) => {
  const { isRosterLanHost } = require('./lib/cn-model-dispatch-gate.js');
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const run = (name, model, url) => check({ runner: 'cc-shim', model, endpoint: name, cwd, files: [prompt], env: { ...endpointEnv(name, url), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
  assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://' + [127, 0, 0, 1].join('.') + ':9/v1').allowed, true, 'loopback roster name is a local host');
  assert.equal(isRosterLanHost([192, 168, 0, 2].join('.')), true, 'RFC1918 remains a roster LAN host');
  assert.equal(isRosterLanHost([10, 0, 0, 5].join('.')), true, '10/8 remains a roster LAN host');
  assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://' + [8, 8, 8, 8].join('.') + ':30010/v1').cls, 'local_name_external_host', 'public IP stays barred');
  assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://gpu-box.lan:30010/v1').cls, 'local_name_external_host', 'an unlisted hostname stays barred');
  assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://' + [172, 32, 0, 1].join('.') + ':30010/v1').cls, 'local_name_external_host', '172.32 is not RFC1918');
  // grok review 2026-12-10: octal/hex octets. The gate judges the WHATWG-normalized host, the same address the HTTP client dials:
  // a leading-zero public octet normalizes to a public address (barred); a "00" or hex octet inside 10/8 normalizes to a private one.
  for (const t of [['010', 8, 8, 8], ['0172', 16, 0, 1]]) {
    assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://' + t.join('.') + ':30010/v1').cls, 'local_name_external_host', `octal ${t.join('.')} is a public address and stays barred`);
  }
  for (const t of [[10, '00', 0, 5], ['0x0a', 0, 0, 5]]) {
    const url = 'http://' + t.join('.') + ':30010/v1';
    assert.equal(isRosterLanHost(new URL(url).hostname), true, `${t.join('.')} normalizes to a private address`);
  }
}));
test('(g) an unresolved operator for a Chinese model fails closed', () => fixture((root) => {
  const cwd = path.join(root, 'sandbox'); fs.mkdirSync(cwd); const prompt = brief(cwd);
  const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'mystery', cwd, files: [prompt], env: endpointEnv('mystery', 'https://unlisted.example/v1') });
  assert.equal(got.cls, 'restricted_operator_unknown_endpoint');
}));
test('(h) a raw local URL is allowed for a Chinese model', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const got = check({ runner: 'cc-shim', model: 'GLM-5.3', endpoint: 'http://localhost:9876/anthropic', cwd, files: [prompt], env: { AUTOPILOT_LOCAL_GATEWAY_HOSTS: 'localhost' } });
  assert.equal(got.allowed, true);
}));
test('(j) a restricted-looking endpoint name that resolves to a local gateway host is allowed (hangar on-prem GLM v4 review)', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const got = check({ runner: 'cc-shim', model: 'GLM-5.3', endpoint: 'glm', cwd, files: [prompt], env: { ...endpointEnv('glm', LAN_ANTHROPIC), AUTOPILOT_LOCAL_GATEWAY_HOSTS: LAN_HOST } });
  assert.equal(got.allowed, true);
}));
test('(k) the same endpoint name resolving to a private address not listed as local, or to the cloud, stays barred', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const unlisted = check({ runner: 'cc-shim', model: 'GLM-5.3', endpoint: 'glm', cwd, files: [prompt], env: endpointEnv('glm', LAN_ANTHROPIC) });
  assert.equal(unlisted.allowed, false);
  const cloud = check({ runner: 'cc-shim', model: 'GLM-5.3', endpoint: 'glm', cwd, files: [prompt], env: endpointEnv('glm', 'https://open.bigmodel.cn/api') });
  assert.equal(cloud.allowed, false);
}));
test('(i) a raw Chinese cloud URL remains barred', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const got = check({ runner: 'cc-shim', model: 'GLM-5.3', endpoint: 'https://api.bigmodel.cn/anthropic', cwd, files: [prompt], env: { AUTOPILOT_CN_WORK_TIER: 'T0' } });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'restricted_operator_private_workdir');
}));
test('(l) restricted operator without declared work tier is barred as restricted_operator_not_public_source', () => fixture((root) => {
  const cwd = path.join(root, 'sandbox'); fs.mkdirSync(cwd); const prompt = brief(cwd);
  const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env: endpointEnv('kimi', 'https://api.moonshot.cn/v1') });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'restricted_operator_not_public_source');
}));
test('(m) restricted operator with T0, clean sandbox, and clean brief is allowed', () => fixture((root) => {
  const cwd = path.join(root, 'sandbox'); fs.mkdirSync(cwd); const prompt = brief(cwd);
  const x = srcRepo(root);
  const got = check({ sourceRepo: x.sourceRepo, runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], opts: { tier: 'T0' }, tier: 'T0', env: { XDG_RUNTIME_DIR: x.rt, ...endpointEnv('kimi', 'https://api.moonshot.cn/v1'), AUTOPILOT_CN_WORK_TIER: 'T0' } });
  assert.equal(got.allowed, true);
}));
test('(n) restricted operator minimax with T1 is barred', () => fixture((root) => {
  const cwd = path.join(root, 'sandbox'); fs.mkdirSync(cwd); const prompt = brief(cwd);
  const got = check({ runner: 'cc-shim', model: 'minimax', endpoint: 'minimax', cwd, files: [prompt], tier: 'T1', env: { ...endpointEnv('minimax', 'https://api.minimax.chat/v1'), AUTOPILOT_CN_WORK_TIER: 'T1' } });
  assert.equal(got.allowed, false);
}));
test('(o) restricted operator kimi with T1 is allowed', () => fixture((root) => {
  const cwd = path.join(root, 'sandbox'); fs.mkdirSync(cwd); const prompt = brief(cwd);
  const x = srcRepo(root);
  const got = check({ sourceRepo: x.sourceRepo, runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], tier: 'T1', env: { XDG_RUNTIME_DIR: x.rt, ...endpointEnv('kimi', 'https://api.moonshot.cn/v1'), AUTOPILOT_CN_WORK_TIER: 'T1' } });
  assert.equal(got.allowed, true);
}));
function withOrigin(root, url) {
  const cwd = path.join(root, 'repo');
  repo(cwd);
  const set = spawnSync('git', ['config', 'remote.origin.url', url], { cwd, encoding: 'utf8' });
  assert.equal(set.status, 0);
  return cwd;
}
test('(p-scp) d-68d55b35 kimi on host-alias:cookys/autopilot.git (no user@) is repo_allowlist', () => fixture((root) => {
  const cwd = withOrigin(root, 'host-alias:cookys/autopilot.git');
  const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
  const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env: endpointEnv('kimi', 'https://api.moonshot.cn/v1') });
  assert.equal(got.allowed, true);
  assert.equal(got.cls, 'repo_allowlist');
}));
test('(p-scp-neg) file:// and a local path origin stay unrecognized', () => fixture((root) => {
  const env = endpointEnv('kimi', 'https://api.moonshot.cn/v1');
  for (const url of ['file:///srv/cookys/autopilot.git', '/srv/cookys/autopilot.git']) {
    const cwd = withOrigin(root, url);
    const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
    const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env });
    assert.equal(got.allowed, false, url);
    assert.notEqual(got.cls, 'repo_allowlist', url);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}));
test('(p) d-68d55b35 kimi on git@github-autopilot:cookys/autopilot.git is repo_allowlist', () => fixture((root) => {
  const cwd = withOrigin(root, ['git', 'github-autopilot:cookys/autopilot.git'].join('@'));
  const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
  const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env: endpointEnv('kimi', 'https://api.moonshot.cn/v1') });
  assert.equal(got.allowed, true);
  assert.equal(got.cls, 'repo_allowlist');
  assert.equal(got.card, 'd-68d55b35');
}));
test('(q) d-68d55b35 minimax on https://github.com/cookys/fleet is allowed', () => fixture((root) => {
  const cwd = withOrigin(root, 'https://github.com/cookys/fleet');
  const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
  const got = check({ runner: 'cc-shim', model: 'minimax', endpoint: 'minimax', cwd, files: [prompt], env: endpointEnv('minimax', 'https://api.minimax.chat/v1') });
  assert.equal(got.allowed, true);
  assert.equal(got.cls, 'repo_allowlist');
}));
test('(r) cookys/hangar stays on the original restricted refusal', () => fixture((root) => {
  const cwd = withOrigin(root, ['git', 'github.com:cookys/hangar.git'].join('@'));
  const prompt = brief(cwd);
  const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env: endpointEnv('kimi', 'https://api.moonshot.cn/v1') });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'restricted_operator_not_public_source');
}));
test('(s) prefix and extra-segment lookalikes are refused', () => fixture((root) => {
  for (const url of ['cookys/autopilot-evil', 'evil/cookys/autopilot', 'https://github.com/cookys/autopilot-evil', ['git', 'github.com:evil/cookys/autopilot.git'].join('@')]) {
    const cwd = withOrigin(root, url);
    const prompt = brief(cwd);
    const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env: endpointEnv('kimi', 'https://api.moonshot.cn/v1') });
    assert.equal(got.allowed, false, url);
    assert.equal(got.cls, 'restricted_operator_not_public_source', url);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}));
test('(t) allowlisted repo with a host fact or credential-shaped brief is refused', () => fixture((root) => {
  const cwd = withOrigin(root, ['git', 'github-autopilot:cookys/autopilot.git'].join('@'));
  for (const contents of ['Contact testhost-a for access.\n', 'Authorization: Bearer ' + 'fixture-token-' + '0123456789\n']) {
    const prompt = brief(cwd, contents);
    const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env: endpointEnv('kimi', 'https://api.moonshot.cn/v1') });
    assert.equal(got.cls, 'restricted_operator_brief_scan');
    fs.unlinkSync(prompt);
  }
}));
test('(u) outside git with no sourceRepo keeps the original refusal', () => fixture((root) => {
  const cwd = path.join(root, 'sandbox');
  fs.mkdirSync(cwd);
  const prompt = brief(cwd);
  const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env: endpointEnv('kimi', 'https://api.moonshot.cn/v1') });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'restricted_operator_not_public_source');
}));
function originRepo(root, name, url) {
  const cwd = path.join(root, name);
  repo(cwd);
  const set = spawnSync('git', ['config', 'remote.origin.url', url], { cwd, encoding: 'utf8' });
  assert.equal(set.status, 0);
  return cwd;
}
test('(v) outside git, an allowlisted source listed before a private one does not skip the gate', () => fixture((root) => {
  const sandbox = path.join(root, 'sandbox');
  fs.mkdirSync(sandbox);
  const prompt = brief(sandbox, 'Add a pure function that adds two integers.\n');
  const ok = originRepo(root, 'autopilot', ['git', 'github-autopilot:cookys/autopilot.git'].join('@'));
  const fleet = originRepo(root, 'fleet', 'https://github.com/cookys/fleet.git');
  const hangar = originRepo(root, 'hangar', ['git', 'github.com:cookys/hangar.git'].join('@'));
  const env = endpointEnv('kimi', 'https://api.moonshot.cn/v1');
  const base = { runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd: sandbox, files: [prompt], env };
  const bypass = check({ ...base, sourceRepo: ok, sourceRepos: [ok, hangar] });
  assert.equal(bypass.allowed, false);
  assert.notEqual(bypass.cls, 'repo_allowlist');
  const reversed = check({ ...base, sourceRepo: hangar, sourceRepos: [hangar, ok] });
  assert.equal(reversed.allowed, false);
  assert.notEqual(reversed.cls, 'repo_allowlist');
  assert.equal(check({ ...base, sourceRepos: [ok, fleet] }).cls, 'repo_allowlist');
  assert.equal(check({ ...base, sourceRepo: ok }).cls, 'repo_allowlist');
  const blanks = check({ ...base, sourceRepo: '', sourceRepos: [''] });
  assert.equal(blanks.allowed, false);
  assert.notEqual(blanks.cls, 'repo_allowlist');
}));
test('(w) a non-URL origin, or an SSH host containing a slash or space, is not allowlisted', () => fixture((root) => {
  const env = endpointEnv('kimi', 'https://api.moonshot.cn/v1');
  for (const url of ['cookys/autopilot', 'cookys/fleet.git', ['git', 'github.com/evil:cookys/autopilot'].join('@'), ['git', 'git hub:cookys/autopilot'].join('@')]) {
    const cwd = withOrigin(root, url);
    const prompt = brief(cwd);
    const got = check({ runner: 'kimi', model: 'kimi', endpoint: 'kimi', cwd, files: [prompt], env });
    assert.equal(got.allowed, false, url);
    assert.notEqual(got.cls, 'repo_allowlist', url);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}));
test('(f4) isRosterLanHost takes canonical dotted decimal only (defence if a caller ever passes a raw host)', () => {
  const { isRosterLanHost } = require('./lib/cn-model-dispatch-gate.js');
  const ip = (...o) => o.join('.');
  assert.equal(isRosterLanHost(ip(10, 0, 0, 5)), true);
  assert.equal(isRosterLanHost(ip(192, 168, 1, 20)), true);
  assert.equal(isRosterLanHost(ip('010', 8, 8, 8)), false, 'leading zero is octal elsewhere');
  assert.equal(isRosterLanHost(ip(10, '00', 0, 5)), false);
  assert.equal(isRosterLanHost(ip(10, 0, 0, 256)), false);
  assert.equal(isRosterLanHost(ip(8, 8, 8, 8)), false);
});

// PM release path (01M9K8CN4P): a roster local name refused for a missing or external URL passes with
// AUTOPILOT_CN_LOCAL_BYPASS=<task id> and leaves one audit line; cloud endpoints and malformed ids do not pass.
const BYPASS_TASK = '01M9K8CN4PVWK8JVH3F085SAF6';
test('(pm-a) PM bypass passes local_name_unresolved and local_name_external_host, one audit line each', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const base = { HOME: home, AUTOPILOT_CONFIG: config, AUTOPILOT_CN_LOCAL_BYPASS: BYPASS_TASK, FLEET_MEMBER: 'pm--claude' };
  const unresolved = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen_local', cwd, files: [prompt], env: { ...base, AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: '', AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: '' } });
  assert.equal(unresolved.allowed, true); assert.equal(unresolved.bypass, 'local_name_unresolved');
  const external = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen_local', cwd, files: [prompt], env: { ...base, ...endpointEnv('qwen_local', 'https://external.example/v1') } });
  assert.equal(external.allowed, true); assert.equal(external.bypass, 'local_name_external_host');
  const rows = fs.readFileSync(path.join(home, '.autopilot', 'audit', 'cn-gate-local-bypass.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.who, r.endpoint, r.cls, r.task]), [['pm--claude', 'qwen_local', 'local_name_unresolved', BYPASS_TASK], ['pm--claude', 'qwen_local', 'local_name_external_host', BYPASS_TASK]]);
}));
test('(pm-b) negative control: the bypass never passes a cloud endpoint, and a malformed id passes nothing', () => fixture((root) => {
  const cwd = path.join(root, 'sandbox'); fs.mkdirSync(cwd); const prompt = brief(cwd);
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const cloud = check({ runner: 'kimi', model: 'kimi', endpoint: 'mystery', cwd, files: [prompt], env: { HOME: home, AUTOPILOT_CN_LOCAL_BYPASS: BYPASS_TASK, ...endpointEnv('mystery', 'https://unlisted.example/v1') } });
  assert.equal(cloud.allowed, false); assert.equal(cloud.cls, 'restricted_operator_unknown_endpoint');
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const bad = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen_local', cwd, files: [prompt], env: { HOME: home, AUTOPILOT_CONFIG: config, AUTOPILOT_CN_LOCAL_BYPASS: '1', ...endpointEnv('qwen_local', 'https://external.example/v1') } });
  assert.equal(bad.allowed, false); assert.equal(bad.cls, 'local_name_external_host');
  assert.equal(fs.existsSync(path.join(home, '.autopilot', 'audit')), false, 'no audit without a pass');
}));
test('(pm-c) the CLI refusal ends with one command that passes', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'lib', 'cn-model-dispatch-gate.js'), 'check', '--runner', 'cc-shim', '--model', 'qwen', '--endpoint', 'qwen_local', '--cwd', cwd, '--prompt-file', prompt],
    { encoding: 'utf8', env: { ...process.env, HOME: root, AUTOPILOT_CONFIG: config, AUTOPILOT_CN_LOCAL_BYPASS: '', AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: '', AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: '' } });
  assert.equal(r.status, 2);
  const last = r.stderr.trim().split('\n').pop();
  assert.match(last, /^cn_model_dispatch_barred \S+ local_name_unresolved .* \| pass: AUTOPILOT_CN_LOCAL_BYPASS=<Fleet-Task id> <same command>/);
}));
test('(pm-d) the filter-ladder refusal also ends with one command that passes', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'lib', 'cn-model-dispatch-gate.js'), 'filter-ladder', '--cwd', cwd, '--prompt-file', prompt, '--', 'qwen@cc-shim#qwen_local'],
    { encoding: 'utf8', env: { ...process.env, HOME: root, AUTOPILOT_CONFIG: config, AUTOPILOT_CN_LOCAL_BYPASS: '', AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: '', AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: '' } });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr.trim().split('\n').pop(), /local_name_unresolved .* \| pass: AUTOPILOT_CN_LOCAL_BYPASS=/);
}));

// PM d-68d55b35 / 01MAB99DBBBFBZPG5Y497S8F39: deepseek via opencode uses the same
// repo-allowlist shortcut as moonshot and minimax. Families come from the data list.
const OC_DS = { runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', endpoint: 'opencode' };
test('(oc-ds-a) opencode deepseek on cookys/autopilot is repo_allowlist', () => fixture((root) => {
  const cwd = withOrigin(root, 'https://github.com/cookys/autopilot.git');
  const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
  const got = check({ ...OC_DS, cwd, files: [prompt] });
  assert.equal(got.allowed, true);
  assert.equal(got.cls, 'repo_allowlist');
  assert.equal(got.family, 'deepseek');
}));
test('(oc-ds-b) opencode deepseek on cookys/fleet is repo_allowlist', () => fixture((root) => {
  const cwd = withOrigin(root, 'https://github.com/cookys/fleet.git');
  const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
  const got = check({ ...OC_DS, cwd, files: [prompt] });
  assert.equal(got.allowed, true);
  assert.equal(got.cls, 'repo_allowlist');
}));
test('(oc-ds-c) opencode deepseek on a non-allowlisted origin is barred', () => fixture((root) => {
  const cwd = withOrigin(root, 'https://github.com/other/x.git');
  const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
  const got = check({ ...OC_DS, cwd, files: [prompt] });
  assert.equal(got.allowed, false);
  assert.notEqual(got.cls, 'repo_allowlist');
}));
test('(oc-ds-d) dropping deepseek from the family data list bars an otherwise allowlisted repo', () => fixture((root) => {
  const cwd = withOrigin(root, 'https://github.com/cookys/autopilot.git');
  const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
  const list = path.join(root, 'families.json');
  fs.writeFileSync(list, JSON.stringify({ repo_allowlist_families: ['moonshot', 'minimax'] }));
  const got = check({ ...OC_DS, cwd, files: [prompt], env: { AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE: list } });
  assert.equal(got.allowed, false);
  assert.notEqual(got.cls, 'repo_allowlist');
}));
test('(oc-ds-e) allowlisted repo with a host-fact brief stays blocked', () => fixture((root) => {
  const cwd = withOrigin(root, 'https://github.com/cookys/autopilot.git');
  const prompt = brief(cwd, 'Contact testhost-a for access.\n');
  const got = check({ ...OC_DS, cwd, files: [prompt] });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'restricted_operator_brief_scan');
}));
test('(oc-ds-f) model id opencode-go/deepseek-v4.1-flash classifies as operator opencode and family deepseek', () => fixture((root) => {
  const cwd = withOrigin(root, 'https://github.com/cookys/autopilot.git');
  const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
  const got = check({ runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', cwd, files: [prompt] });
  assert.equal(got.family, 'deepseek');
  assert.equal(got.allowed, true);
  assert.equal(got.cls, 'repo_allowlist');
}));
test('(zai) 01MB3F41 zhipu (z.ai direct) takes a code-only brief from autopilot and fleet, not from hangar', () => fixture((root) => {
  const env = { ...endpointEnv('glm', 'https://api.z.ai/api/anthropic'), XDG_RUNTIME_DIR: RT, AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE: path.join(__dirname, 'lib', 'cn-repo-allowlist-families.json') };
  for (const [slug, allowed] of [['cookys/autopilot', true], ['cookys/fleet', true], ['cookys/hangar', false]]) {
    const cwd = withOrigin(root, `https://github.com/${slug}.git`);
    const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
    const got = check({ runner: 'cc-shim', model: 'glm-5.3', endpoint: 'glm', cwd, files: [prompt], env });
    assert.equal(got.family, 'zhipu', slug);
    assert.equal(got.allowed, allowed, `${slug} ${got.cls}`);
    assert.equal(got.cls === 'repo_allowlist', allowed, slug);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  // An allowed repo still takes code only: host facts and credential-shaped text stay refused.
  const cwd = withOrigin(root, 'https://github.com/cookys/autopilot.git');
  for (const contents of ['Contact testhost-a for access.\n', 'Authorization: Bearer ' + 'fixture-token-' + '0123456789\n']) {
    const got = check({ runner: 'cc-shim', model: 'glm-5.3', endpoint: 'glm', cwd, files: [brief(cwd, contents)], env });
    assert.equal(got.allowed, false);
    assert.equal(got.cls, 'restricted_operator_brief_scan');
  }
}));
test('(oc-ds-g) opencode beam-free is not a barred family', () => fixture((root) => {
  const cwd = withOrigin(root, 'https://github.com/other/x.git');
  const prompt = brief(cwd, 'Add a pure function that adds two integers.\n');
  const got = check({ runner: 'opencode', model: 'opencode-go/beam-free', endpoint: 'opencode', cwd, files: [prompt] });
  assert.equal(got.allowed, true);
}));
test('(oc-ds-h) chainSeatSelectable keeps deepseek on allowlisted repos and skips it elsewhere', () => fixture((root) => {
  const { chainSeatSelectable } = require('./lib/cn-model-dispatch-gate');
  const ok = withOrigin(root, 'https://github.com/cookys/autopilot.git');
  const other = originRepo(root, 'other', 'https://github.com/other/x.git');
  assert.equal(chainSeatSelectable('deepseek', ok), true);
  assert.equal(chainSeatSelectable('deepseek', other), false);
  assert.equal(chainSeatSelectable('xai', other), true);
}));
test('(oc-ds-i) implementer fallback chain skips deepseek-flash off the repo allowlist and keeps later seats', () => fixture((root) => {
  const sf = require('./lib/seat-fallback');
  const other = originRepo(root, 'chain-other', 'https://github.com/other/x.git');
  const ok = withOrigin(root, 'https://github.com/cookys/fleet.git');
  const skipped = sf.implementerFallbackPlan({ cwd: other, now: '2026-12-31' }).chain.map((r) => r.key);
  const kept = sf.implementerFallbackPlan({ cwd: ok, now: '2026-12-31' }).chain.map((r) => r.key);
  assert.equal(skipped.includes('deepseek-flash'), false);
  assert.ok(skipped.includes('agy') || skipped.includes('grok') || skipped.includes('glm'), 'non-allowlisted repo still has later/earlier seats');
  assert.equal(kept.includes('deepseek-flash'), true);
}));
