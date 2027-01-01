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
  execFileSync('git', ['-c', 'user.name=Data Class Test', '-c', 'user.email=data-class-policy@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base'], { cwd: repo });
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

test('an allowlisted repo does not open other families (zhipu and deepseek stay barred)', () => {
  const env = sandboxEnv();
  const fleet = makeRepo(env, 'fleet', 'github-autopilot:cookys/fleet.git');
  const r1 = checkLane(env, fleet, ['--engine', 'glm-5.3', '--runner', 'zhipu']);
  assert.equal(r1.status, 3, 'zhipu is not in the exception');
  // deepseek is not in the lane exception; the chain/gate path is separate.
  const r2 = checkLane(env, fleet, ['--engine', 'opencode-go/deepseek-v4.1-flash', '--runner', 'opencode']);
  assert.equal(r2.status, 3, 'deepseek is not in the lane exception');
});

test('a private-lane refusal names the rule and the exception scope', () => {
  const env = sandboxEnv();
  const dir = makeRepo(env, 'hangar', 'https://github.com/cookys/hangar.git');
  const r = checkLane(env, dir, ['--engine', 'glm-5.3', '--runner', 'zhipu']);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /cloud Chinese or unknown/);
  assert.match(r.stderr, /exception scope/);
  assert.match(r.stderr, /cookys\/fleet/);
  assert.match(r.stderr, /minimax, moonshot/);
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
function ip(...octets) { return octets.join('.'); }
function novaRow(baseUrl) {
  return {
    id: 'novafam-9', model: 'novafam-9', state: 'ok', max_concurrency: 3, free: 1,
    dispatch: { endpoint: 'novafam_ep', base_url: baseUrl, rank: 5, roles: ['implementer'], family: 'novafam', aliases: ['novafam-9'] },
  };
}
// Sandbox with a fake fleet feed serving a complete fleet.model-pool/1 document
// (builtin sections + the given local_engines rows).
function novaEnv(rows) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dcp-nova-home-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dcp-nova-bin-'));
  TMP_DIRS.push(home, bin);
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  const doc = require('./model-pool').builtinDoc();
  doc.local_engines = rows;
  const docFile = path.join(home, 'pool-doc.json');
  fs.writeFileSync(docFile, JSON.stringify(doc));
  const fleet = path.join(bin, 'fleet');
  fs.writeFileSync(fleet, `#!/usr/bin/env bash\nif [[ "$1" == feed && "$2" == show ]]; then\n  node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(d)}]}))' "${docFile}"\n  exit 0\nfi\nexit 1\n`);
  fs.chmodSync(fleet, 0o755);
  const env = { ...process.env, HOME: home, AUTOPILOT_HOME: path.join(home, '.autopilot'), AUTOPILOT_FLEET_BIN: fleet, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce' };
  for (const k of Object.keys(env)) if (k.startsWith('AUTOPILOT_ENDPOINT_')) delete env[k];
  delete env.AUTOPILOT_ENDPOINTS_ENV;
  return env;
}
function novaRepo(env) { return makeRepo(env, 'priv-x', 'https://github.com/other/priv-x.git'); }

test('(a) published unknown family on a private address passes the private lane (local runner)', () => {
  const env = novaEnv([novaRow(`http://${ip(10, 7, 3, 9)}:8781`)]);
  const r = checkLane(env, novaRepo(env), ['--engine', 'novafam-9', '--endpoint', 'novafam_ep', '--runner', 'local']);
  assert.equal(r.status, 0, r.stderr);
});

test('(e) cloud runner opencode with the same published row stays refused', () => {
  const env = novaEnv([novaRow(`http://${ip(10, 7, 3, 9)}:8781`)]);
  const r = checkLane(env, novaRepo(env), ['--engine', 'novafam-9', '--endpoint', 'novafam_ep', '--runner', 'opencode']);
  assert.equal(r.status, 3, r.stderr);
});

test('(f) cloud runner codex with the same published row stays refused', () => {
  const env = novaEnv([novaRow(`http://${ip(10, 7, 3, 9)}:8781`)]);
  const r = checkLane(env, novaRepo(env), ['--engine', 'novafam-9', '--endpoint', 'novafam_ep', '--runner', 'codex']);
  assert.equal(r.status, 3, r.stderr);
});

test('(g) cloud runner grok with the same published row stays refused', () => {
  const env = novaEnv([novaRow(`http://${ip(10, 7, 3, 9)}:8781`)]);
  const r = checkLane(env, novaRepo(env), ['--engine', 'novafam-9', '--endpoint', 'novafam_ep', '--runner', 'grok']);
  assert.equal(r.status, 3, r.stderr);
});

test('(h) blank runner with the same published row stays refused', () => {
  const env = novaEnv([novaRow(`http://${ip(10, 7, 3, 9)}:8781`)]);
  const r = checkLane(env, novaRepo(env), ['--engine', 'novafam-9', '--endpoint', 'novafam_ep']);
  assert.equal(r.status, 3, r.stderr);
});

test('(b) same row with a public --base-url stays refused', () => {
  const env = novaEnv([novaRow(`http://${ip(10, 7, 3, 9)}:8781`)]);
  const r = checkLane(env, novaRepo(env), ['--engine', 'novafam-9', '--endpoint', 'novafam_ep', '--base-url', 'http://93.184.216.34:8781']);
  assert.equal(r.status, 3, r.stderr);
});

test('(b2) same row, --runner local, public --base-url stays refused (grok dc01)', () => {
  const env = novaEnv([novaRow(`http://${ip(10, 7, 3, 9)}:8781`)]);
  const r = checkLane(env, novaRepo(env), ['--engine', 'novafam-9', '--endpoint', 'novafam_ep', '--runner', 'local', '--base-url', 'http://93.184.216.34:8781']);
  assert.equal(r.status, 3, r.stderr);
});

// Fleet-Task 01MAPPK3N64MCG3QXHD20XP34X: a caller --base-url that is a hostname
// (qwen4-host.local), not an IP literal, never rides on the row's private base_url:
// published-local classifyHost rejects every hostname (DNS can point anywhere — the
// transport policy's stance), so the local-runner release stays refused exactly like
// the public-IP (b2) case, while the private IP-literal caller url is released ((a)).
// The brief's literal shape (qwen4-a3b on the registered qwen4_35b_local endpoint)
// is released by the endpoint-NAME path in checkLaneStrict (data-class-policy.js:518),
// which never consults --base-url (verified rc=0 for every base-url spelling); the
// brief forbids touching that judgment, so the hostname-vs-IP-literal contract is
// pinned here on the published-row caller-URL path that enforces it.
test('(b3) same row, --runner local, a hostname (not an IP literal) --base-url stays refused', () => {
  const env = novaEnv([novaRow(`http://${ip(10, 7, 3, 9)}:8781`)]);
  const r = checkLane(env, novaRepo(env), ['--engine', 'novafam-9', '--endpoint', 'novafam_ep', '--runner', 'local', '--base-url', 'http://qwen4-host.local:8781']);
  assert.equal(r.status, 3, r.stderr);
});

test('(c) no published row for the unknown family stays refused', () => {
  const env = novaEnv([]);
  const r = checkLane(env, novaRepo(env), ['--engine', 'novafam-9', '--endpoint', 'novafam_ep']);
  assert.equal(r.status, 3, r.stderr);
});

test('(d) a link-local row address stays refused', () => {
  const env = novaEnv([novaRow(`http://${ip(169, 254, 9, 9)}:8781`)]);
  const r = checkLane(env, novaRepo(env), ['--engine', 'novafam-9', '--endpoint', 'novafam_ep']);
  assert.equal(r.status, 3, r.stderr);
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

// Fleet-Task 01MAPPK3N64MCG3QXHD20XP34X — the missing publishedEp definition.
// checkLaneStrict referenced publishedEp (the "fam === 'unknown' && publishedEp &&
// ..." line in the private-lane names loop) without ever defining it, so an
// unknown-family model on a private lane threw ReferenceError instead of returning
// a verdict. The fix restores the one-line definition (Boolean(endpoint) &&
// publishedLocal.isPublishedLocalEndpoint(endpoint, '', { env, model: names }));
// these 13 in-process cases mirror the PM probe (probe-data-class.js): a stubbed
// model-pool localEngines row (novafam-9 on endpoint novafam_ep, base_url
// on a private RFC1918 address) and checkLane({ lane: 'hangar', engine: 'novafam-9',
// model: 'novafam-9', dataClass: 'code', ...case }, policy, {}).
//
// Expected (PM ruling — follow the existing behavior, do not tighten the gate):
// released for probe 1 ('local' with the published endpoint, no public url),
// probe 7 ('cc-shim' given the local endpoint novafam_ep) and probe 9 (the 'local'
// runner without an endpoint — see the note above probe 8/13); the other 10 are
// refused. Before the publishedEp fix the no-endpoint cases are red (they die in
// the ReferenceError). The in-process stub only affects these tests; the CLI
// subprocess tests above are untouched.
const dcp = require('./data-class-policy');
const poolMod = require('./model-pool');

// Flattened localEngines row shape (what publishedPrivateModelOk and
// published-local publishedRows consume): endpoint/base_url are top-level.
const NOVA_ROW = {
  id: 'novafam-9', model: 'novafam-9', endpoint: 'novafam_ep', base_url: `http://${ip(10, 7, 3, 9)}:8781`,
  rank: 5, roles: ['implementer'], family: 'novafam', aliases: ['novafam-9'],
  context_cap: null, autocompact_window: null, max_tokens: null, effort: null,
  timeout_ms: null, max_concurrency: 3, state: 'ok', free: 1,
};

// One probe case, in-process, with the stubbed pool row and a deterministic
// environment; everything is saved and restored in finally so no other test
// (or module state) sees the stub. The namespace URL gives the shared published
// judgment (published-local isPublishedLocalEndpoint) a private address source
// without touching the real HOME; the isolated HOME keeps any endpoints.env out
// (same 'dcp-home-' prefix as sandboxEnv, cleaned via TMP_DIRS on exit).
function runProbeCase(caseObj, wantOk, label) {
  const KEYS = ['HOME', 'AUTOPILOT_ENDPOINT_NOVAFAM_EP_URL', 'AUTOPILOT_ENDPOINT_NOVAFAM_EP_TOKEN', 'AUTOPILOT_ENDPOINTS_ENV', 'ANTHROPIC_COMPATIBLE_BASE_URL', 'ANTHROPIC_COMPATIBLE_AUTH_TOKEN', 'AUTOPILOT_DATA_CLASS_LANE_MODE'];
  const saved = {};
  for (const k of KEYS) saved[k] = process.env[k];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dcp-home-'));
  TMP_DIRS.push(home);
  process.env.HOME = home;
  process.env.AUTOPILOT_ENDPOINT_NOVAFAM_EP_URL = `http://${ip(10, 7, 3, 9)}:8781`;
  for (const k of ['AUTOPILOT_ENDPOINT_NOVAFAM_EP_TOKEN', 'AUTOPILOT_ENDPOINTS_ENV', 'ANTHROPIC_COMPATIBLE_BASE_URL', 'ANTHROPIC_COMPATIBLE_AUTH_TOKEN']) delete process.env[k];
  process.env.AUTOPILOT_DATA_CLASS_LANE_MODE = 'enforce';
  const origLocalEngines = poolMod.localEngines;
  poolMod.localEngines = () => ({ source: 'stub', version: 1, list: [NOVA_ROW], skipped: [] });
  try {
    const policy = dcp.loadPolicy();
    const r = dcp.checkLane({ lane: 'hangar', engine: 'novafam-9', model: 'novafam-9', dataClass: 'code', ...caseObj }, policy, {});
    assert.equal(r.ok, wantOk, `${label}: wanted ok=${wantOk}, got ${JSON.stringify(r)}`);
  } finally {
    poolMod.localEngines = origLocalEngines;
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('probe 1/13: local runner with the published endpoint (no public url) is released', () => {
  runProbeCase({ runner: 'local', endpoint: 'novafam_ep' }, true, 'probe 1/13');
});

test('probe 2/13: blank runner with the endpoint stays refused', () => {
  runProbeCase({ runner: '', endpoint: 'novafam_ep' }, false, 'probe 2/13');
});

test('probe 3/13: opencode without an endpoint stays refused (ReferenceError before the fix)', () => {
  runProbeCase({ runner: 'opencode' }, false, 'probe 3/13');
});

test('probe 4/13: codex without an endpoint stays refused', () => {
  runProbeCase({ runner: 'codex' }, false, 'probe 4/13');
});

test('probe 5/13: grok without an endpoint stays refused', () => {
  runProbeCase({ runner: 'grok' }, false, 'probe 5/13');
});

test('probe 6/13: opencode with the endpoint stays refused', () => {
  runProbeCase({ runner: 'opencode', endpoint: 'novafam_ep' }, false, 'probe 6/13');
});

test('probe 7/13: cc-shim given the local endpoint novafam_ep is released', () => {
  runProbeCase({ runner: 'cc-shim', endpoint: 'novafam_ep' }, true, 'probe 7/13');
});

// probe 8/13 and 9/13 — PM ruling: both follow the existing behavior, the gate is
// NOT tightened. A 'local' runner without an endpoint already runs the model on
// its own machine, so publishedPrivateModelOk releases the name by model name
// against the row's private base_url (verified vs ede31a265e27 — released there
// too, not a new hole); probe 9/13 expects released. Probe 8/13 takes the real
// path, cc-shim with endpoint=cc-shim, which the PM ran and is refused.
test('probe 8/13: cc-shim with endpoint=cc-shim stays refused', () => {
  runProbeCase({ runner: 'cc-shim', endpoint: 'cc-shim' }, false, 'probe 8/13');
});

test('probe 9/13: local runner without an endpoint is released', () => {
  runProbeCase({ runner: 'local' }, true, 'probe 9/13');
});

test('probe 10/13: local runner with the endpoint and a public base-url stays refused', () => {
  runProbeCase({ runner: 'local', endpoint: 'novafam_ep', url: `http://${ip(93, 184, 216, 34)}:8781` }, false, 'probe 10/13');
});

test('probe 11/13: kimi without an endpoint stays refused', () => {
  runProbeCase({ runner: 'kimi' }, false, 'probe 11/13');
});

test('probe 12/13: agy with the endpoint stays refused', () => {
  runProbeCase({ runner: 'agy', endpoint: 'novafam_ep' }, false, 'probe 12/13');
});

test('probe 13/13: cursor with the endpoint stays refused', () => {
  runProbeCase({ runner: 'cursor', endpoint: 'novafam_ep' }, false, 'probe 13/13');
});