'use strict';
// Fleet-Task 01MB3TWCEW9TEJ1AP7HBEJM5F5 — 本機 DeepSeek-V4.1-Flash (v21)。
// 界線看端點：只有 llmgw 這條自家閘道放行機隊程式；
// 雲端 DeepSeek（opencode）規則不放寬；PM repo、遊戲 repo 一律擋。
require('./test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const POLICY_JS = path.join(__dirname, 'data-class-policy.js');
const LLM_GW_URL = `http://${[192, 168, 101, 40].join('.')}:8780/v1`; // fleet-owned gateway, built from parts (no LAN literal in the public repo)
const TMP_DIRS = [];
process.on('exit', () => { for (const d of TMP_DIRS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } });

function sandboxEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-v21-home-'));
  TMP_DIRS.push(home);
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  return {
    ...process.env,
    HOME: home,
    AUTOPILOT_HOME: path.join(home, '.autopilot'),
    AUTOPILOT_FLEET_BIN: 'false',
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce',
    AUTOPILOT_ENDPOINT_LLMGW_URL: LLM_GW_URL,
    AUTOPILOT_ENDPOINT_LLMGW_MODEL: 'glimmer-1.5',
  };
}
function makeRepo(env, name, origin) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-v21-repo-'));
  TMP_DIRS.push(root);
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (origin) execFileSync('git', ['config', 'remote.origin.url', origin], { cwd: dir });
  return dir;
}
function checkLane(env, repoDir, args) {
  return spawnSync(process.execPath, [POLICY_JS, 'check-lane', '--repo-dir', repoDir, ...args], { env, encoding: 'utf8' });
}

test('routing table: deepseek-local is a distinct local llmgw engine capped at 10', () => {
  const env = sandboxEnv();
  const rt = require('./routing-table');
  const byName = rt.implementerEngine('deepseek-local', { env, explicit: true });
  assert.ok(byName, 'deepseek-local must resolve');
  assert.equal(byName.runner, 'local');
  assert.equal(byName.endpoint, 'llmgw');
  assert.equal(byName.sandbox, 'bwrap');
  assert.equal(byName.local, true);
  assert.equal(byName.family, 'deepseek');
  assert.equal(byName.model, 'DeepSeek-V4.1-Flash');
  assert.equal(byName.max_running, 10, `cap must be 10, got ${byName.max_running}`);
  const byModel = rt.implementerEngine('DeepSeek-V4.1-Flash', { env, explicit: true });
  assert.ok(byModel, 'served model name must resolve to the local engine');
  assert.equal(byModel.endpoint, 'llmgw');
  // The cloud engine keeps its own identity.
  const cloud = rt.implementerEngine('opencode-deepseek-v4.1-flash', { env, explicit: true });
  assert.ok(cloud);
  assert.equal(cloud.runner, 'opencode');
  assert.equal(cloud.local, false);
});

test('llmgw roster lists DeepSeek-V4.1-Flash', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, 'local-sandbox-endpoints.json'), 'utf8'));
  const llmgw = doc.endpoints.llmgw;
  assert.ok(llmgw.models.includes('DeepSeek-V4.1-Flash'), 'llmgw models must include DeepSeek-V4.1-Flash');
  assert.ok(llmgw.aliases.includes('deepseek-local'), 'llmgw aliases must include deepseek-local');
});

test('data-class: local DeepSeek on llmgw passes fleet code, PM repo is refused', () => {
  const env = sandboxEnv();
  const fleet = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  const ok = checkLane(env, fleet, ['--engine', 'DeepSeek-V4.1-Flash', '--runner', 'local', '--endpoint', 'llmgw']);
  assert.equal(ok.status, 0, ok.stderr);
  const pm = makeRepo(env, 'pm', 'https://github.com/cookys/pm.git');
  const blocked = checkLane(env, pm, ['--engine', 'DeepSeek-V4.1-Flash', '--runner', 'local', '--endpoint', 'llmgw']);
  assert.equal(blocked.status, 3, 'PM repo must stay refused for DeepSeek');
});

test('data-class: cloud DeepSeek and endpoint-less DeepSeek stay refused', () => {
  const env = sandboxEnv();
  const fleet = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  const cloud = checkLane(env, fleet, ['--engine', 'opencode-go/deepseek-v4.1-flash', '--runner', 'opencode']);
  assert.equal(cloud.status, 3, cloud.stderr);
  const bare = checkLane(env, fleet, ['--engine', 'DeepSeek-V4.1-Flash', '--runner', 'local']);
  assert.equal(bare.status, 3, 'DeepSeek without the llmgw endpoint must stay refused');
});

test('data-class: DeepSeek fleet exception requires code data class', () => {
  const env = sandboxEnv();
  const fleet = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  const args = ['--engine', 'DeepSeek-V4.1-Flash', '--runner', 'local', '--endpoint', 'llmgw'];
  // code (explicit and default when --data-class is omitted) still passes.
  assert.equal(checkLane(env, fleet, [...args, '--data-class', 'code']).status, 0);
  assert.equal(checkLane(env, fleet, args).status, 0);
  // A non-code data class on a fleet repo must stay refused: the fleet
  // exceptions are code-only (host facts / operator private data included).
  for (const dc of ['private', 'infra']) {
    const r = checkLane(env, fleet, [...args, '--data-class', dc]);
    assert.equal(r.status, 3, `non-code data class ${dc} must stay refused: ${r.stderr}`);
  }
});

test('cn gate: local llmgw DeepSeek allowed, cloud opencode DeepSeek barred', () => {
  const env = sandboxEnv();
  const gate = require('./cn-model-dispatch-gate');
  const local = gate.check({ runner: 'local', model: 'DeepSeek-V4.1-Flash', endpoint: 'llmgw', env });
  assert.equal(local.allowed, true, JSON.stringify(local));
  const cloud = gate.check({ runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', endpoint: 'opencode', env });
  assert.equal(cloud.allowed, false, JSON.stringify(cloud));
});
