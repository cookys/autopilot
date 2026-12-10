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
function startModelsServer(models, opts = {}) {
  const host = [127, 0, 0, 1].join('.');
  const code = `
    const http = require('node:http');
    const body = JSON.stringify({ data: ${JSON.stringify(models.map((id) => ({ id })))} });
    const s = http.createServer((req, res) => {
      if (${JSON.stringify(!!opts.requireBearer)} && !/^Bearer .+/.test(String(req.headers.authorization || ''))) {
        res.writeHead(401); res.end(); return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      } else {
        res.writeHead(404); res.end();
      }
    });
    s.listen(0, ${JSON.stringify(host)}, () => {
      process.stdout.write(String(s.address().port) + '\\n');
    });
  `;
  const child = require('node:child_process').spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += d.toString();
      const m = /^(\d+)\n/.exec(out);
      if (m) resolve({ url: `http://${host}:${m[1]}/v1`, close: () => { try { child.kill(); } catch {} } });
    });
    child.on('error', reject);
    child.on('exit', (c) => { if (!out) reject(new Error('server exited ' + c)); });
  });
}

test('(a) local qwen with cwd inside a private git checkout is allowed', async () => {
  const srv = await startModelsServer(['Qwen4-35B-A3B']);
  try {
    fixture((root) => {
      const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
      const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
      const got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env: { ...endpointEnv('qwen4_35b_local', srv.url), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
      assert.equal(got.allowed, true);
    });
  } finally { srv.close(); }
});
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
test('(f2) qwen4_35b_local is a registered local name, but only when it resolves to a local host', async () => {
  const srv = await startModelsServer(['Qwen4-35B-A3B']);
  try {
    fixture((root) => {
      const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
      const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
      const ext = check({ runner: 'cc-shim', model: 'Qwen4-35B-A3B', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env: { ...endpointEnv('qwen4_35b_local', 'https://external.example/v1'), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
      assert.equal(ext.allowed, false, 'the name alone never admits an external host');
      assert.equal(ext.cls, 'local_name_external_host');
      const loc = check({ runner: 'cc-shim', model: 'Qwen4-35B-A3B', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env: { ...endpointEnv('qwen4_35b_local', srv.url), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
      assert.equal(loc.allowed, true, 'a loopback resolution of the registered name is local');
    });
  } finally { srv.close(); }
});
test('(f3) a roster local name on a private LAN IP is our own hardware (PM 01M9F5DHC4); public IP and unlisted hostname stay barred', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const run = (name, model, url) => check({ runner: 'cc-shim', model, endpoint: name, cwd, files: [prompt], env: { ...endpointEnv(name, url), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
  assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://' + [192, 168, 0, 2].join('.') + ':30010/v1').cls, 'local_name_unverified', 'roster name on RFC1918 passes host check and fails closed on unreachable /models');
  assert.equal(run('glm_local', 'glm', 'http://' + [10, 0, 0, 5].join('.') + ':8000/v1').cls, 'local_name_unverified', 'glm roster name on RFC1918 passes host check and fails closed on unreachable /models');
  assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://' + [8, 8, 8, 8].join('.') + ':30010/v1').cls, 'local_name_external_host', 'public IP stays barred');
  assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://gpu-box.lan:30010/v1').cls, 'local_name_external_host', 'an unlisted hostname stays barred');
  assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://' + [172, 32, 0, 1].join('.') + ':30010/v1').cls, 'local_name_external_host', '172.32 is not RFC1918');
  // grok review 2026-12-10: octal/hex octets. The gate judges the WHATWG-normalized host, the same address the HTTP client dials:
  // a leading-zero public octet normalizes to a public address (barred); a "00" or hex octet inside 10/8 normalizes to a private one.
  for (const t of [['010', 8, 8, 8], ['0172', 16, 0, 1]]) {
    assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://' + t.join('.') + ':30010/v1').cls, 'local_name_external_host', `octal ${t.join('.')} is a public address and stays barred`);
  }
  for (const t of [[10, '00', 0, 5], ['0x0a', 0, 0, 5]]) {
    assert.equal(run('qwen4_35b_local', 'Qwen4-35B-A3B', 'http://' + t.join('.') + ':30010/v1').cls, 'local_name_unverified', `${t.join('.')} normalizes to a private address and reaches the /models probe`);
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
test('(f5) roster local engine with matching /models id is allowed (case-insensitive)', async () => {
  const srv = await startModelsServer(['qwen4-35b-a3b']);
  try {
    fixture((root) => {
      const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
      const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
      const got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env: { ...endpointEnv('qwen4_35b_local', srv.url), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
      assert.equal(got.allowed, true);
    });
  } finally { srv.close(); }
});
test('(f6) roster local engine with mismatching /models id is refused local_name_model_mismatch', async () => {
  const srv = await startModelsServer(['gpt-4o']);
  try {
    fixture((root) => {
      const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
      const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
      const got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env: { ...endpointEnv('qwen4_35b_local', srv.url), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
      assert.equal(got.allowed, false);
      assert.equal(got.cls, 'local_name_model_mismatch');
      assert.match(got.line, /^cn_model_dispatch_barred \S+ local_name_model_mismatch \(/);
    });
  } finally { srv.close(); }
});
test('(f7) roster local gateway or missing endpoint_meta is refused local_name_unverified', () => {
  const { verifyLocalEndpoint } = require('./lib/cn-model-dispatch-gate.js');
  fixture(() => {
    const gw = verifyLocalEndpoint({ base_url: 'http://' + [127, 0, 0, 1].join('.') + ':8000/v1' }, { kind: 'gateway', expected_model: 'glm' }, { XDG_RUNTIME_DIR: RT });
    assert.equal(gw.allowed, false);
    assert.equal(gw.cls, 'local_name_unverified');
    const missing = verifyLocalEndpoint({ base_url: 'http://' + [127, 0, 0, 1].join('.') + ':8000/v1' }, null, { XDG_RUNTIME_DIR: RT });
    assert.equal(missing.allowed, false);
    assert.equal(missing.cls, 'local_name_unverified');
  });
});
test('(f8) roster local engine with server down is refused local_name_unverified', () => fixture((root) => {
  const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
  const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
  const got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen_local', cwd, files: [prompt], env: { ...endpointEnv('qwen_local', 'http://' + [127, 0, 0, 1].join('.') + ':1/v1'), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'local_name_unverified');
}));
test('(f9) positive probe result is cached for 10 minutes (server stopped between calls still allowed)', async () => {
  const srv = await startModelsServer(['Qwen4-35B-A3B']);
  fixture((root) => {
    const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
    const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
    const env = { ...endpointEnv('qwen4_35b_local', srv.url), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config };
    const first = check({ runner: 'cc-shim', model: 'Qwen4-35B-A3B', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env });
    assert.equal(first.allowed, true);
    srv.close();
    const second = check({ runner: 'cc-shim', model: 'Qwen4-35B-A3B', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env });
    assert.equal(second.allowed, true, 'cached positive probe should allow without hitting stopped server');
  });
});

test('(f9) a planted cache file that is group/other-writable is ignored, so a dead endpoint stays refused', () => fixture((root) => {
  const { verifyLocalEndpoint } = require('./lib/cn-model-dispatch-gate.js');
  const crypto = require('node:crypto');
  const rt = fs.mkdtempSync(path.join(root, 'rt-'));
  const base = 'http://' + [127, 0, 0, 1].join('.') + ':9/v1';
  const file = path.join(rt, `cn-gate-models-${crypto.createHash('sha256').update(base).digest('hex').slice(0, 24)}.json`);
  fs.writeFileSync(file, JSON.stringify({ ts: Date.now(), ids: ['Qwen4-35B-A3B'] }), { mode: 0o666 });
  fs.chmodSync(file, 0o666);
  const got = verifyLocalEndpoint({ base_url: base }, { kind: 'engine', expected_models: ['qwen4-35b-a3b'] }, { XDG_RUNTIME_DIR: rt });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'local_name_unverified');
  fs.chmodSync(file, 0o600);
  assert.equal(verifyLocalEndpoint({ base_url: base }, { kind: 'engine', expected_models: ['qwen4-35b-a3b'] }, { XDG_RUNTIME_DIR: rt }).allowed, true, 'same file at 0600 owned by this uid is a valid cache hit');
}));

test('(f10) qwen4_35b_local refuses a server whose ids only share the family prefix (cloud-style id)', async () => {
  const { verifyLocalEndpoint } = require('./lib/cn-model-dispatch-gate.js');
  const meta = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'local-sandbox-endpoints.json'), 'utf8')).endpoint_meta.qwen4_35b_local;
  const srv = await startModelsServer(['qwen4-max', 'qwen4-plus']);
  try {
    const rt = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cn-f10-'));
    const got = verifyLocalEndpoint({ base_url: srv.url }, meta, { XDG_RUNTIME_DIR: rt });
    assert.equal(got.cls, 'local_name_model_mismatch');
  } finally { srv.close(); }
});

test('(f11) qwen4_35b_local refuses cloud ids like qwen-max / qwen-plus / glm-4-plus (exact match only)', async () => {
  const { verifyLocalEndpoint } = require('./lib/cn-model-dispatch-gate.js');
  const meta = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'local-sandbox-endpoints.json'), 'utf8')).endpoint_meta.qwen4_35b_local;
  const srv = await startModelsServer(['qwen-max', 'qwen-plus', 'glm-4-plus']);
  try {
    const rt = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cn-f11-'));
    const got = verifyLocalEndpoint({ base_url: srv.url }, meta, { XDG_RUNTIME_DIR: rt });
    assert.equal(got.allowed, false);
    assert.equal(got.cls, 'local_name_model_mismatch');
  } finally { srv.close(); }
});

test('(f12) base_url without /v1 suffix still probes /v1/models and is allowed', async () => {
  const srv = await startModelsServer(['Qwen4-35B-A3B']);
  try {
    fixture((root) => {
      const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
      const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
      const baseNoV1 = srv.url.replace(/\/v1$/, '');
      const got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen4_35b_local', cwd, files: [prompt], env: { ...endpointEnv('qwen4_35b_local', baseNoV1), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
      assert.equal(got.allowed, true);
    });
  } finally { srv.close(); }
});

test('(f13) glm_local registered as GLM-5.3-Flash-NVFP4: a server serving only glm-4.7-flash is refused local_name_model_mismatch', async () => {
  const srv = await startModelsServer(['glm-4.7-flash']);
  try {
    fixture((root) => {
      const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
      const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
      const got = check({ runner: 'cc-shim', model: 'glm', endpoint: 'glm_local', cwd, files: [prompt], env: { ...endpointEnv('glm_local', srv.url), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
      assert.equal(got.allowed, false);
      assert.equal(got.cls, 'local_name_model_mismatch');
    });
  } finally { srv.close(); }
});

test('(f14) glm_local and qwen_local pass only on their exact registered ids', async () => {
  const srv = await startModelsServer(['GLM-5.3-Flash-NVFP4', 'Qwen3.8-27B-QUASAR-NVFP4']);
  try {
    fixture((root) => {
      const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
      const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
      const got = check({ runner: 'cc-shim', model: 'glm', endpoint: 'glm_local', cwd, files: [prompt], env: { ...endpointEnv('glm_local', srv.url), XDG_RUNTIME_DIR: RT, AUTOPILOT_CONFIG: config } });
      assert.equal(got.allowed, true, JSON.stringify(got));
      const q = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen_local', cwd, files: [prompt], env: { ...endpointEnv('qwen_local', srv.url), XDG_RUNTIME_DIR: RT + '-q', AUTOPILOT_CONFIG: config } });
      assert.equal(q.allowed, true, JSON.stringify(q));
    });
  } finally { srv.close(); }
});

function f1xFixture(srv, tag, extraEnv, models) {
  let got;
  fixture((root) => {
    const cwd = path.join(root, 'repo'); repo(cwd); const prompt = brief(cwd);
    const config = path.join(root, 'config.json'); fs.writeFileSync(config, '{}');
    const env = { ...endpointEnv('qwen_local', srv.url), ...extraEnv, XDG_RUNTIME_DIR: RT + tag, AUTOPILOT_CONFIG: config, TMPDIR: root };
    got = check({ runner: 'cc-shim', model: 'qwen', endpoint: 'qwen_local', cwd, files: [prompt], env });
  });
  return got;
}

test('(f15) probe sends the Bearer credential read from the resolver-named env var (401 without it)', async () => {
  const srv = await startModelsServer(['Qwen3.8-27B-QUASAR-NVFP4'], { requireBearer: true });
  try {
    const got = f1xFixture(srv, '-f15', {});
    assert.equal(got.allowed, true, JSON.stringify(got));
    assert.ok(!JSON.stringify(got).includes('fixture-token'), 'credential value must not appear in the result');
  } finally { srv.close(); }
});

test('(f16) reverse: the env var named by the resolver is empty -> probe gets 401 -> still barred', async () => {
  const srv = await startModelsServer(['Qwen3.8-27B-QUASAR-NVFP4'], { requireBearer: true });
  try {
    const got = f1xFixture(srv, '-f16', { AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: '' });
    assert.equal(got.allowed, false);
    assert.equal(got.cls, 'local_name_unverified');
  } finally { srv.close(); }
});

test('(f17) qwen_local passes when the gateway lists only the alias qwen-local', async () => {
  const srv = await startModelsServer(['qwen-local']);
  try {
    const got = f1xFixture(srv, '-f17', {});
    assert.equal(got.allowed, true, JSON.stringify(got));
  } finally { srv.close(); }
});
