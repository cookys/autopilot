'use strict';
// data-class-policy.test.js — the private-lane fleet/autopilot code-only exception
// (Fleet-Task 01MB0MQNVDX8DP426Y0H8AJ656). A private lane whose judged repo origin slug
// is on the CN repo allowlist (cookys/fleet, cookys/autopilot) may take the subscribed
// CN families (minimax, moonshot) for code-class dispatch. Every other private repo,
// every other family, and a folder name impersonating fleet stay barred. The brief's
// outbound content scans live on the dispatch-gate side (cn-model-dispatch-gate.test.js).
//
// The lane judgment is by repo origin (remote.origin.url through normalizeOriginSlug),
// never by folder name: the allowlisted fixtures below use github-autopilot:cookys/fleet.git
// — a slug the lane pins do not recognize, so laneFromRepo gives '' (private) and the
// exception is the only thing that can pass it. Before the fix these cases are red.
require('./test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const POLICY_JS = path.join(__dirname, 'data-class-policy.js');
const TMP_DIRS = [];
process.on('exit', () => { for (const d of TMP_DIRS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });

// Sandbox HOME/AUTOPILOT_HOME; the fleet feed is disabled so the model pool reads the
// builtin doc (cn-repo-allowlist-families.json). The lane registry and the policy are
// repo files; the git env is scrubbed by test-git-env.
function sandboxEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dcp-home-'));
  TMP_DIRS.push(home);
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  return {
    ...process.env,
    HOME: home,
    AUTOPILOT_HOME: path.join(home, '.autopilot'),
    AUTOPILOT_FLEET_BIN: 'false',
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce',
  };
}

function makeRepo(env, name, origin) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dcp-repo-'));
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

test('a fleet-origin repo passes the subscribed CN families on the private lane (the ticket red case)', () => {
  const env = sandboxEnv();
  const fleet = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  // The ticket's four dispatch shapes.
  const r1 = checkLane(env, fleet, ['--engine', 'minimax-m4', '--runner', 'local', '--endpoint', 'minimax']);
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = checkLane(env, fleet, ['--engine', 'minimax-m4', '--runner', 'cc-shim', '--endpoint', 'minimax']);
  assert.equal(r2.status, 0, r2.stderr);
  const r3 = checkLane(env, fleet, ['--engine', 'opencode-go/minimax-m4', '--runner', 'opencode']);
  assert.equal(r3.status, 0, r3.stderr);
  const r4 = checkLane(env, fleet, ['--engine', 'kimi-code/kimi-k3', '--runner', 'kimi']);
  assert.equal(r4.status, 0, r4.stderr);
});

test('an autopilot-origin repo passes the same families (pinned origin and an unpinned one)', () => {
  const env = sandboxEnv();
  // github-autopilot:cookys/autopilot.git is a lane pin, so this one rides the internal
  // autopilot lane and passes with or without the exception (a regression pin).
  const pinned = makeRepo(env, 'autopilot', 'github-autopilot:cookys/autopilot.git');
  const r0 = checkLane(env, pinned, ['--engine', 'opencode-go/kimi-k3', '--runner', 'opencode']);
  assert.equal(r0.status, 0, r0.stderr);
  // An autopilot checkout whose origin the lane pins do not recognize lands on the
  // private lane: only the exception can pass it (red before the fix).
  const unpinned = makeRepo(env, 'autopilot2', 'git@github.example:cookys/autopilot.git');
  const r1 = checkLane(env, unpinned, ['--engine', 'opencode-go/kimi-k3', '--runner', 'opencode']);
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = checkLane(env, unpinned, ['--engine', 'minimax-m4', '--runner', 'local', '--endpoint', 'minimax']);
  assert.equal(r2.status, 0, r2.stderr);
});

test('a linked worktree of a fleet repo passes (the worktree shares the repo origin)', () => {
  const env = sandboxEnv();
  const repo = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'base'], { cwd: repo });
  const wt = path.join(path.dirname(repo), 'fleet-wt');
  execFileSync('git', ['worktree', 'add', '-q', wt, '-b', 'wt-cn-gate'], { cwd: repo });
  const r = checkLane(env, wt, ['--engine', 'minimax-m4', '--runner', 'local', '--endpoint', 'minimax']);
  assert.equal(r.status, 0, r.stderr);
});

test('hangar, pm and game repos stay barred', () => {
  const env = sandboxEnv();
  const cases = [
    ['hangar', 'https://github.com/cookys/hangar.git'],
    ['pm', 'https://github.com/cookys/pm.git'],
    ['game-x', 'https://github.com/twgameproject/game-x.git'],
  ];
  for (const [name, origin] of cases) {
    const dir = makeRepo(env, name, origin);
    const r = checkLane(env, dir, ['--engine', 'minimax-m4', '--runner', 'local', '--endpoint', 'minimax']);
    assert.equal(r.status, 3, `${name} must stay barred`);
    assert.match(r.stderr, /is private/);
  }
});

test('a folder named fleet with a foreign or missing origin is barred (the name is not the judgment)', () => {
  const env = sandboxEnv();
  const spoof = makeRepo(env, 'fleet', 'https://github.com/other/fleet.git');
  const r1 = checkLane(env, spoof, ['--engine', 'minimax-m4', '--runner', 'local']);
  assert.equal(r1.status, 3, 'a folder named fleet with a foreign origin is barred');
  const noOrigin = makeRepo(env, 'fleet', null);
  const r2 = checkLane(env, noOrigin, ['--engine', 'minimax-m4', '--runner', 'local']);
  assert.equal(r2.status, 3, 'a repo with no origin is barred');
});

test('an allowlisted repo does not open other families (zhipu runner stays barred; opencode DeepSeek is released)', () => {
  const env = sandboxEnv();
  const fleet = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  const r1 = checkLane(env, fleet, ['--engine', 'glm-5.3', '--runner', 'zhipu', '--data-class', 'code']);
  assert.equal(r1.status, 3, 'zhipu is not in the exception');
  // Operator a-58b42e36: opencode DeepSeek on an allowlisted repo is released.
  const r2 = checkLane(env, fleet, ['--engine', 'opencode-go/deepseek-v4.1-flash', '--runner', 'opencode', '--data-class', 'code']);
  assert.equal(r2.status, 0, r2.stderr);
});

test('a private-lane refusal names the rule and the exception scope', () => {
  const env = sandboxEnv();
  const dir = makeRepo(env, 'hangar', 'https://github.com/cookys/hangar.git');
  const r = checkLane(env, dir, ['--engine', 'glm-5.3', '--runner', 'zhipu', '--data-class', 'code']);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /cloud Chinese or unknown/);
  assert.match(r.stderr, /exception scope/);
  assert.match(r.stderr, /cookys\/fleet/);
  assert.match(r.stderr, /minimax, moonshot/);
});

test('an allowlisted repo passes opencode-go endpoint for lane families only (endpoint release)', () => {
  const env = sandboxEnv();
  const fleet = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  // (a) minimax model with opencode-go endpoint
  const r1 = checkLane(env, fleet, ['--engine', 'opencode-go/minimax-m4', '--runner', 'opencode', '--endpoint', 'opencode-go']);
  assert.equal(r1.status, 0, r1.stderr);
  // (b) moonshot model with opencode-go endpoint
  const r2 = checkLane(env, fleet, ['--engine', 'opencode-go/kimi-k3', '--runner', 'opencode', '--endpoint', 'opencode-go']);
  assert.equal(r2.status, 0, r2.stderr);
  // (d) opencode GLM is released on a private lane (operator a-58b42e36)
  const r3 = checkLane(env, fleet, ['--engine', 'opencode-go/glm-5.3', '--runner', 'opencode', '--endpoint', 'opencode-go', '--data-class', 'code']);
  assert.equal(r3.status, 0, r3.stderr);
  // (e) opencode DeepSeek on an allowlisted repo is released
  const r4 = checkLane(env, fleet, ['--engine', 'opencode-go/deepseek-v4.1-flash', '--runner', 'opencode', '--endpoint', 'opencode-go', '--data-class', 'code']);
  assert.equal(r4.status, 0, r4.stderr);
});

test('a non-allowlisted private repo stays barred with opencode-go endpoint (c)', () => {
  const env = sandboxEnv();
  const hangar = makeRepo(env, 'hangar', 'https://github.com/cookys/hangar.git');
  const r = checkLane(env, hangar, ['--engine', 'opencode-go/minimax-m4', '--runner', 'opencode', '--endpoint', 'opencode-go']);
  assert.equal(r.status, 3, 'non-allowlisted repo must stay barred');
});

test('a github.com fleet origin still infers the internal fleet lane (unchanged by this fix)', () => {
  const env = sandboxEnv();
  const fleet = makeRepo(env, 'fleet', 'https://github.com/cookys/fleet.git');
  const r = checkLane(env, fleet, ['--engine', 'minimax-m4', '--runner', 'local']);
  assert.equal(r.status, 0, r.stderr);
});

// Codex review round 3 (origin-multiple-urls): git fetches the FIRST origin URL while
// `git config --get remote.origin.url` returns the LAST. The exception's origin judgment
// must follow the primary fetch URL, so a foreign first URL with an appended allowlisted
// slug stays barred, and an allowlisted first URL passes even with a foreign URL appended.
function checkLaneOnly(env, args) {
  return spawnSync(process.execPath, [POLICY_JS, 'check-lane', ...args], { env, encoding: 'utf8' });
}

test('opencode-go GLM passes on any private repo (operator a-58b42e36)', () => {
  const env = sandboxEnv();
  const priv = makeRepo(env, 'priv-x', 'https://github.com/other/priv-x.git');
  const r = checkLane(env, priv, ['--engine', 'opencode-go/glm-5.3', '--runner', 'opencode-go', '--data-class', 'code']);
  assert.equal(r.status, 0, r.stderr);
});

test('opencode-go GLM stays barred on the infra (hangar) lane', () => {
  const env = sandboxEnv();
  const r = checkLaneOnly(env, ['--lane', 'hangar', '--engine', 'opencode-go/glm-5.3', '--runner', 'opencode-go', '--data-class', 'code']);
  assert.equal(r.status, 3, 'infra lanes are never released for GLM');
});

test('opencode-go DeepSeek passes on allowlisted fleet and autopilot origins only', () => {
  const env = sandboxEnv();
  const fleet = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  assert.equal(checkLane(env, fleet, ['--engine', 'opencode-go/deepseek-v4.1-flash', '--runner', 'opencode-go', '--data-class', 'code']).status, 0);
  const autopilot = makeRepo(env, 'autopilot2', 'git@github.example:cookys/autopilot.git');
  assert.equal(checkLane(env, autopilot, ['--engine', 'opencode-go/deepseek-v4.1-flash', '--runner', 'opencode-go', '--data-class', 'code']).status, 0);
  const priv = makeRepo(env, 'priv-x', 'https://github.com/other/priv-x.git');
  assert.equal(checkLane(env, priv, ['--engine', 'opencode-go/deepseek-v4.1-flash', '--runner', 'opencode-go', '--data-class', 'code']).status, 3, 'non-allowlisted private repo must stay barred');
});

test('opencode GLM/DeepSeek without an explicit code data class stay barred (unclassified)', () => {
  const env = sandboxEnv();
  const priv = makeRepo(env, 'priv-x', 'https://github.com/other/priv-x.git');
  assert.equal(checkLane(env, priv, ['--engine', 'opencode-go/glm-5.3', '--runner', 'opencode-go']).status, 3,
    'omitted data class must not activate the GLM exception');
  const fleet = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  assert.equal(checkLane(env, fleet, ['--engine', 'opencode-go/deepseek-v4.1-flash', '--runner', 'opencode-go']).status, 3,
    'omitted data class must not activate the DeepSeek exception');
});

test('non-opencode runners stay barred for GLM and DeepSeek even on fleet', () => {
  const env = sandboxEnv();
  const fleet = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  assert.equal(checkLane(env, fleet, ['--engine', 'glm-5.3', '--runner', 'zhipu', '--data-class', 'code']).status, 3);
  assert.equal(checkLane(env, fleet, ['--engine', 'deepseek-v4.1-flash', '--runner', 'codex']).status, 3);
  assert.equal(checkLane(env, fleet, ['--engine', 'opencode-go/deepseek-v4.1-flash', '--runner', 'codex', '--data-class', 'code']).status, 3);
});

test('a repo with two origin URLs is judged by the first (fetch) URL, not the last', () => {
  const env = sandboxEnv();
  const foreignFirst = makeRepo(env, 'fleet-mixed', 'https://github.com/other/fleet.git');
  execFileSync('git', ['config', '--add', 'remote.origin.url', 'github-autopilot:cookys/fleet.git'], { cwd: foreignFirst });
  const barred = checkLane(env, foreignFirst, ['--engine', 'minimax-m4', '--runner', 'local', '--endpoint', 'minimax']);
  assert.equal(barred.status, 3, 'a foreign fetch URL with an appended allowlisted slug must stay barred');
  assert.match(barred.stderr, /is private/);
  const allowFirst = makeRepo(env, 'fleet-mixed2', 'github-autopilot:cookys/fleet.git');
  execFileSync('git', ['config', '--add', 'remote.origin.url', 'https://github.com/other/fleet.git'], { cwd: allowFirst });
  const allowed = checkLane(env, allowFirst, ['--engine', 'minimax-m4', '--runner', 'local', '--endpoint', 'minimax']);
  assert.equal(allowed.status, 0, allowed.stderr);
});