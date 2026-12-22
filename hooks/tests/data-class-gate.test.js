'use strict';
// M1 data-class lane gate: a private lane (and any unregistered lane) refuses cloud Chinese models and unknown
// families but allows Claude, OpenAI, Google, xAI and local self-hosted models (PM ruling 01M8P6KWST), at every
// engine reselection point; an internal lane refuses only the deny families. Sandboxed registry,
// no real fleet. Negative controls: shadow/off modes allow what enforce refuses.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const POLICY_JS = path.join(ROOT, 'scripts', 'lib', 'data-class-policy.js');
const RAIL = path.join(ROOT, 'scripts', 'dispatch-hetero.sh');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcg-'));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dcg-home-'));
const AUTOPILOT_HOME = path.join(HOME, '.autopilot');
fs.mkdirSync(AUTOPILOT_HOME, { recursive: true });
const LANES = path.join(tmp, 'lanes.json');
fs.writeFileSync(LANES, JSON.stringify({ lanes: {
  priv: { data_class: 'private', origin: 'manual' },
  open: { data_class: 'internal', origin: 'manual' },
} }));
const baseEnv = { ...process.env, HOME, AUTOPILOT_HOME, AUTOPILOT_DATA_CLASS_LANES_PATH: LANES, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce' };

const DENIED = ['kimi', 'minimax', 'glm-5.4', 'qwen', 'deepseek-v4.1-flash', 'grok-4.7', 'gpt-6.1-terra', 'gemini-4-hydrogen-low', 'agy', 'codex'];
const PRIV_REFUSED = ['kimi', 'minimax', 'glm-5.4', 'qwen', 'deepseek-v4.1-flash', 'cursor']; // cloud Chinese + bare runner name (unknown family)
const PRIV_ALLOWED = ['sonnet', 'opus', 'claude-sonnet-5-5', 'haiku', 'codex', 'gpt-6.1-terra', 'agy', 'gemini-4-hydrogen-low', 'grok-4.7'];
const CN_DENIED = ['kimi', 'minimax', 'glm-5.4', 'qwen', 'deepseek-v4.1-flash'];

function check(args, env = baseEnv) {
  return spawnSync(process.execPath, [POLICY_JS, 'check-lane', ...args], { env, encoding: 'utf8' });
}

test('private lane refuses cloud Chinese models, allows Claude / OpenAI / Google / xAI', () => {
  for (const e of PRIV_REFUSED) assert.strictEqual(check(['--lane', 'priv', '--engine', e]).status, 3, `private lane must refuse ${e}`);
  for (const e of PRIV_ALLOWED) assert.strictEqual(check(['--lane', 'priv', '--engine', e]).status, 0, `private lane must allow ${e}`);
});

test('unregistered lane acceptance (real registry): codex allowed, z.ai refused, local GLM allowed', () => {
  const real = { ...process.env, HOME, AUTOPILOT_HOME, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce' };
  delete real.AUTOPILOT_DATA_CLASS_LANES_PATH;
  // Fake names only: unregistered lanes are private by default, so the same verdicts hold for any
  // name absent from the registry.
  for (const lane of ['private-demo', 'private-demo-2']) {
    assert.strictEqual(check(['--lane', lane, '--engine', 'codex', '--model', 'gpt-6.1-sol'], real).status, 0, `${lane} via codex`);
    assert.strictEqual(check(['--lane', lane, '--engine', 'glm-5.4', '--endpoint', 'glm-zai'], real).status, 3, `${lane} via z.ai`);
    assert.strictEqual(check(['--lane', lane, '--engine', 'glm-5.3-flash', '--endpoint', 'local-glm'], real).status, 0, `${lane} via local GLM`);
    assert.strictEqual(check(['--lane', lane, '--engine', 'kimi'], real).status, 3, `${lane} via kimi`);
    assert.strictEqual(check(['--lane', lane, '--engine', 'glm-5.3'], real).status, 3, `${lane}: bare glm-5.3 is ambiguous (maybe cloud), refused`);
  }
});

test('unregistered or missing lane is private (fail-closed)', () => {
  assert.strictEqual(check(['--lane', 'nobody', '--engine', 'kimi']).status, 3, 'unregistered lane is private: cloud Chinese refused');
  assert.strictEqual(check(['--lane', 'nobody', '--engine', 'codex']).status, 0, 'unregistered lane is private: codex allowed');
  assert.strictEqual(check(['--engine', 'kimi']).status, 3);
  assert.strictEqual(check(['--lane', 'priv']).status, 3, 'no engine is refused');
  assert.strictEqual(check(['--lane', 'priv', '--engine', 'codex', '--model', 'kimi']).status, 3, 'every name must pass');
});

test('internal lane allows cloud Chinese models except for transcript tasks (agy resolves to Gemini)', () => {
  for (const e of CN_DENIED) assert.strictEqual(check(['--lane', 'open', '--engine', e]).status, 0, e);
  for (const e of CN_DENIED) assert.strictEqual(check(['--lane', 'open', '--engine', e, '--data-class', 'transcript']).status, 3, `${e} transcript`);
  for (const e of ['sonnet', 'codex', 'grok-4.7', 'agy', 'gemini-4-hydrogen-low']) assert.strictEqual(check(['--lane', 'open', '--engine', e]).status, 0, e);
});

test('brief Lane header drives the verdict (the rail path, --prompt-file)', () => {
  const brief = (lane) => {
    const f = path.join(tmp, `brief-${lane}.md`);
    fs.writeFileSync(f, `Engine: sonnet\nRole: inventory\nLane: ${lane}\nSize: S\n\nbody\n`);
    return f;
  };
  assert.strictEqual(check(['--prompt-file', brief('priv'), '--engine', 'kimi']).status, 3);
  assert.strictEqual(check(['--prompt-file', brief('priv'), '--engine', 'gpt-6.1-terra']).status, 0);
  assert.strictEqual(check(['--prompt-file', brief('open'), '--engine', 'gpt-6.1-terra']).status, 0);
  assert.strictEqual(check(['--prompt-file', path.join(tmp, 'missing.md'), '--engine', 'kimi']).status, 3, 'unreadable brief = private');
});

test('rail wiring pin: fallback, shed pre-check, and the normal route call check-lane', () => {
  const src = fs.readFileSync(RAIL, 'utf8');
  assert.strictEqual((src.match(/data-class-policy\.js" check-lane/g) || []).length, 3);
});

test('shed routing (lib/shed-routing) skips a private lane whose target is a cloud Chinese engine (reason=data_class); allowed targets still route', () => {
  const { applyShedRouting } = require(path.join(ROOT, 'hooks', 'lib', 'shed-routing.js'));
  const mkBm = (name, target) => {
    const bm = path.join(tmp, name);
    fs.writeFileSync(bm, JSON.stringify({ schema: 'capacity.burn_more/1', run_id: 'bm-dcg', generated_at: new Date().toISOString(),
      shed: { pools: [{ pool: 'p', seats: ['s'] }], rules: { mechanical_classes: ['文件'], targets_in_order: [target], keep_on_origin: [], prefer: 'x' } } }));
    return bm;
  };
  const saved = { ...process.env };
  Object.assign(process.env, { HOME, AUTOPILOT_HOME, AUTOPILOT_DATA_CLASS_LANES_PATH: LANES, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce', AUTOPILOT_SHED_ROUTE: '1' });
  try {
    const mk = (lane) => `Engine: sonnet\nRole: inventory\nSize: S\nLane: ${lane}\nInventory files.`;
    process.env.AUTOPILOT_BURN_MORE = mkBm('burn-kimi.json', 'kimi');
    assert.match(applyShedRouting({ task: mk('priv') }), /Shed: skipped reason=data_class/);
    process.env.AUTOPILOT_BURN_MORE = mkBm('burn-codex.json', 'codex');
    assert.match(applyShedRouting({ task: mk('priv') }), /Shed: hit engine=codex/, 'private lane may shed to codex');
    assert.match(applyShedRouting({ task: mk('open') }), /Shed: hit engine=codex/);
    process.env.AUTOPILOT_BURN_MORE = mkBm('burn-kimi.json', 'kimi');
    process.env.AUTOPILOT_DATA_CLASS_LANE_MODE = 'shadow';
    assert.match(applyShedRouting({ task: mk('priv') }), /Shed: hit engine=kimi/, 'negative control: shadow lets the same private brief through');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('negative controls: shadow and off allow what enforce refuses', () => {
  const args = ['--lane', 'priv', '--engine', 'kimi'];
  assert.strictEqual(check(args).status, 3);
  assert.strictEqual(check(args, { ...baseEnv, AUTOPILOT_DATA_CLASS_LANE_MODE: 'shadow' }).status, 0);
  assert.match(check(args, { ...baseEnv, AUTOPILOT_DATA_CLASS_LANE_MODE: 'shadow' }).stderr, /shadow\] would refuse/);
  assert.strictEqual(check(args, { ...baseEnv, AUTOPILOT_DATA_CLASS_LANE_MODE: 'off' }).status, 0);
});

test('missing registry file is fail-closed (exit 3)', () => {
  assert.strictEqual(check(['--lane', 'open', '--engine', 'sonnet'], { ...baseEnv, AUTOPILOT_DATA_CLASS_LANES_PATH: path.join(tmp, 'nope.json') }).status, 3);
});

test('private lane: a Claude-named model on a cloud Chinese endpoint is refused (endpoint receives the prompt)', () => {
  for (const ep of ['glm-zai', 'minimax']) {
    assert.strictEqual(check(['--lane', 'priv', '--engine', 'claude-sonnet-4-5', '--endpoint', ep]).status, 3, `private lane must refuse endpoint ${ep}`);
  }
  for (const ep of ['qwen_local', 'local-glm']) {
    assert.strictEqual(check(['--lane', 'priv', '--engine', 'claude-sonnet-4-5', '--endpoint', ep]).status, 0, `private lane allows local endpoint ${ep}`);
  }
  assert.strictEqual(check(['--lane', 'priv', '--engine', 'claude-sonnet-4-5']).status, 0, 'no endpoint: Claude passes');
});

test('internal lane: runner default models resolve to allowed families (cursor composer-2, not the bare runner name)', () => {
  assert.strictEqual(check(['--lane', 'open', '--engine', 'composer-2']).status, 0);
  assert.strictEqual(check(['--lane', 'open', '--engine', 'cursor']).status, 3, 'bare runner name is unknown; the rail must pass the resolved model');
});

test('rail wiring pin: the normal-route gate sits after default model resolution', () => {
  const src = fs.readFileSync(RAIL, 'utf8');
  const gate = src.indexOf('check-lane --prompt-file "$_gate_prompt"');
  const resolved = src.indexOf('--model is required for runner');
  assert.ok(gate > resolved && resolved > 0, 'check-lane must run after the default MODEL block');
});

test('rail wiring pin: cc-shim with no --endpoint is judged as an unknown endpoint (private lane fail-closed)', () => {
  const src = fs.readFileSync(RAIL, 'utf8');
  assert.match(src, /\[ -z "\$_dcg_ep" \] && \[ "\$IS_CCSHIM" -eq 1 \]; then _dcg_ep="\$RUNNER"/);
  // the policy side: a Claude-named model on the bare runner name as endpoint is refused for a private lane
  assert.strictEqual(check(['--lane', 'priv', '--engine', 'claude-opus-4-7', '--endpoint', 'cc-shim']).status, 3, 'unknown endpoint family stays fail-closed');
  assert.strictEqual(check(['--lane', 'priv', '--engine', 'claude-opus-4-7']).status, 0, 'native Claude runner, no endpoint, still passes');
});

// PM ruling D / 01MAC17TAV7AJYJZ5SXE8FBV9C: seat-named fleet/autopilot lanes are the same
// internal code class as `autopilot` and `fleet`. Cloud Chinese families (moonshot, minimax,
// deepseek) may do code there; transcript, private repos, and infra stay barred.
const REAL_LANE_ENV = (() => {
  const env = { ...process.env, HOME, AUTOPILOT_HOME, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce' };
  delete env.AUTOPILOT_DATA_CLASS_LANES_PATH;
  return env;
})();
const DS = 'opencode-go/deepseek-v4.1-flash';
const CODE_LANES = ['autopilot', 'fleet', 'autopilot--claude', 'fleet--claude'];
const BARRED_LANES = ['private-demo', 'hangar', 'nobody'];

test('deepseek code on fleet/autopilot seat lanes is allowed, same as kimi and minimax', () => {
  for (const lane of CODE_LANES) {
    assert.strictEqual(check(['--lane', lane, '--engine', DS], REAL_LANE_ENV).status, 0, `${lane} deepseek code`);
    assert.strictEqual(check(['--lane', lane, '--engine', 'kimi'], REAL_LANE_ENV).status, 0, `${lane} kimi code`);
    assert.strictEqual(check(['--lane', lane, '--engine', 'minimax'], REAL_LANE_ENV).status, 0, `${lane} minimax code`);
  }
  const brief = path.join(tmp, 'brief-autopilot-claude.md');
  fs.writeFileSync(brief, 'Lane: autopilot--claude\nEngine: opencode\n\nbody\n');
  assert.strictEqual(check(['--prompt-file', brief, '--engine', DS], REAL_LANE_ENV).status, 0, 'Lane header autopilot--claude');
});

test('deepseek transcript stays refused on fleet/autopilot seat lanes', () => {
  for (const lane of CODE_LANES) {
    assert.strictEqual(check(['--lane', lane, '--engine', DS, '--data-class', 'transcript'], REAL_LANE_ENV).status, 3, `${lane} deepseek transcript`);
  }
});

test('deepseek stays refused on lanes that also refuse kimi and minimax', () => {
  for (const lane of BARRED_LANES) {
    assert.strictEqual(check(['--lane', lane, '--engine', DS], REAL_LANE_ENV).status, 3, `${lane} deepseek`);
    assert.strictEqual(check(['--lane', lane, '--engine', 'kimi'], REAL_LANE_ENV).status, 3, `${lane} kimi`);
    assert.strictEqual(check(['--lane', lane, '--engine', 'minimax'], REAL_LANE_ENV).status, 3, `${lane} minimax`);
  }
});

// check-lane with --prompt-file and --repo-dir: the brief Lane and the repo-inferred lane
// (laneFromRepo) both count, the stricter wins, and an uninferable repo (no remote / unknown
// remote) is private. Fake remotes only in throwaway repos; AUTOPILOT_CONFIG_FILE is an empty
// JSON, so originPins falls back to the defaults and no host config is read.
const EMPTY_CONFIG = path.join(tmp, 'empty-config.json');
fs.writeFileSync(EMPTY_CONFIG, '{}');
const REPO_ENV = { ...REAL_LANE_ENV, AUTOPILOT_CONFIG_FILE: EMPTY_CONFIG };

function gitIn(dir, ...args) {
  return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
}
function mkRepo(name, remoteUrl) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  assert.strictEqual(gitIn(dir, 'init', '-q').status, 0, `${name}: git init`);
  if (remoteUrl !== null) {
    assert.strictEqual(gitIn(dir, 'remote', 'add', 'origin', remoteUrl).status, 0, `${name}: remote add`);
  }
  return dir;
}
function briefFile(name, lane) {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, `Lane: ${lane}\nEngine: sonnet\n\nbody\n`);
  return f;
}

test('repo side blocks a cloud Chinese model when the brief Lane is internal (unknown remote)', () => {
  const repo = mkRepo('repo-unknown-remote', 'https://github.com/example/private-project.git');
  const b = briefFile('brief-autopilot-unknown-repo.md', 'autopilot');
  const r = check(['--prompt-file', b, '--repo-dir', repo, '--engine', 'kimi'], REPO_ENV);
  assert.strictEqual(r.status, 3, 'unknown remote must fail closed to private');
  assert.match(r.stderr, /repo/, 'refusal must name the repo side');
  assert.strictEqual(check(['--prompt-file', b, '--repo-dir', repo, '--engine', 'codex'], REPO_ENV).status, 0, 'codex allowed');
  assert.strictEqual(check(['--prompt-file', b, '--repo-dir', repo, '--engine', 'grok-4.7'], REPO_ENV).status, 0, 'grok allowed');
  assert.strictEqual(check(['--prompt-file', b, '--repo-dir', repo, '--engine', 'glm-5.3-flash', '--endpoint', 'local-glm'], REPO_ENV).status, 0, 'local GLM allowed');
});

test('repo side blocks a cloud Chinese model when the brief Lane is internal (no remote)', () => {
  const repo = mkRepo('repo-no-remote', null);
  const b = briefFile('brief-autopilot-noremote.md', 'autopilot');
  const r = check(['--prompt-file', b, '--repo-dir', repo, '--engine', 'kimi'], REPO_ENV);
  assert.strictEqual(r.status, 3, 'a repo with no remote must fail closed to private');
  assert.match(r.stderr, /repo/, 'refusal must name the repo side');
  assert.strictEqual(check(['--prompt-file', b, '--repo-dir', repo, '--engine', 'codex'], REPO_ENV).status, 0, 'codex allowed');
  assert.strictEqual(check(['--prompt-file', b, '--repo-dir', repo, '--engine', 'grok-4.7'], REPO_ENV).status, 0, 'grok allowed');
  assert.strictEqual(check(['--prompt-file', b, '--repo-dir', repo, '--engine', 'glm-5.3-flash', '--endpoint', 'local-glm'], REPO_ENV).status, 0, 'local GLM allowed');
});

test('autopilot repo (clone and linked worktree) keeps the brief Lane verdict', () => {
  const repo = mkRepo('repo-autopilot', 'https://github.com/cookys/autopilot.git');
  fs.writeFileSync(path.join(repo, 'README'), 'test\n');
  assert.strictEqual(gitIn(repo, 'add', 'README').status, 0);
  assert.strictEqual(gitIn(repo, '-c', 'user.name=test', '-c', 'user.email=test@test', 'commit', '-qm', 'init').status, 0);
  const wt = path.join(tmp, 'repo-autopilot-wt');
  assert.strictEqual(gitIn(repo, 'worktree', 'add', '-q', wt).status, 0, 'worktree add');
  const b = briefFile('brief-autopilot-aprepo.md', 'autopilot');
  for (const dir of [repo, wt]) {
    assert.strictEqual(check(['--prompt-file', b, '--repo-dir', dir, '--engine', 'kimi'], REPO_ENV).status, 0, `${dir}: autopilot repo allows kimi`);
  }
});

test('an unregistered brief Lane is still refused on an autopilot repo', () => {
  const repo = mkRepo('repo-autopilot-2', 'https://github.com/cookys/autopilot.git');
  const b = briefFile('brief-unregistered-aprepo.md', 'private-demo');
  assert.strictEqual(check(['--prompt-file', b, '--repo-dir', repo, '--engine', 'kimi'], REPO_ENV).status, 3, 'unregistered Lane stays private on an autopilot repo');
  assert.strictEqual(check(['--prompt-file', b, '--repo-dir', repo, '--engine', 'codex'], REPO_ENV).status, 0);
});

test('only --repo-dir (no --lane, no --prompt-file): autopilot clone and worktree allow cloud Chinese models', () => {
  const repo = mkRepo('repo-autopilot-only-repo-dir', 'https://github.com/cookys/autopilot.git');
  fs.writeFileSync(path.join(repo, 'README'), 'test\n');
  assert.strictEqual(gitIn(repo, 'add', 'README').status, 0);
  assert.strictEqual(gitIn(repo, '-c', 'user.name=test', '-c', 'user.email=test@test', 'commit', '-qm', 'init').status, 0);
  const wt = path.join(tmp, 'repo-autopilot-only-repo-dir-wt');
  assert.strictEqual(gitIn(repo, 'worktree', 'add', '-q', wt).status, 0, 'worktree add');
  for (const dir of [repo, wt]) {
    assert.strictEqual(check(['--repo-dir', dir, '--engine', 'kimi'], REPO_ENV).status, 0, `${dir}: autopilot repo allows kimi with no brief Lane`);
    assert.strictEqual(check(['--repo-dir', dir, '--engine', DS], REPO_ENV).status, 0, `${dir}: deepseek code`);
  }
});

test('--prompt-file without a Lane line: an autopilot repo decides alone', () => {
  const repo = mkRepo('repo-autopilot-no-lane-brief', 'https://github.com/cookys/autopilot.git');
  const f = path.join(tmp, 'brief-no-lane.md');
  fs.writeFileSync(f, 'Engine: sonnet\nRole: inventory\nSize: S\n\nbody\n');
  assert.strictEqual(check(['--prompt-file', f, '--repo-dir', repo, '--engine', 'kimi'], REPO_ENV).status, 0, 'no Lane line: repo decides');
  assert.strictEqual(check(['--prompt-file', f, '--repo-dir', repo, '--engine', DS], REPO_ENV).status, 0, 'no Lane line: deepseek code');
});

test('only --repo-dir: an unrecognized repo is refused and the error names the repo decision', () => {
  const repo = mkRepo('repo-unknown-only-repo-dir', 'https://github.com/example/private-project.git');
  const r = check(['--repo-dir', repo, '--engine', 'kimi'], REPO_ENV);
  assert.strictEqual(r.status, 3, 'unrecognized repo must fail closed');
  assert.match(r.stderr, /repo/, 'refusal must name the repo side');
  assert.match(r.stderr, /private/, 'repo data class must be stated');
  assert.strictEqual(check(['--repo-dir', repo, '--engine', 'codex'], REPO_ENV).status, 0, 'codex allowed');
  const noRemote = mkRepo('repo-noremote-only-repo-dir', null);
  const r2 = check(['--repo-dir', noRemote, '--engine', 'kimi'], REPO_ENV);
  assert.strictEqual(r2.status, 3, 'a repo with no remote must fail closed');
  assert.match(r2.stderr, /repo/, 'refusal must name the repo side');
});

test('negative control: dropping the seat-lane registry rows turns the deepseek code positive red', () => {
  const table = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'routing-table.json'), 'utf8'));
  delete table.lanes['autopilot--claude'];
  delete table.lanes['fleet--claude'];
  const stripped = path.join(tmp, 'lanes-without-seat.json');
  fs.writeFileSync(stripped, JSON.stringify({ lanes: table.lanes }));
  const env = { ...REAL_LANE_ENV, AUTOPILOT_DATA_CLASS_LANES_PATH: stripped };
  assert.strictEqual(check(['--lane', 'autopilot--claude', '--engine', DS], env).status, 3, 'without the seat-lane row, autopilot--claude refuses deepseek');
  assert.strictEqual(check(['--lane', 'autopilot', '--engine', DS], env).status, 0, 'registered autopilot lane still allows deepseek code');
});
