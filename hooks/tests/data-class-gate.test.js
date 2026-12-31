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
const { mkTestTmp, isolateTmp } = require('../../scripts/lib/test-tmp');
isolateTmp('dcg-');

const ROOT = path.resolve(__dirname, '..', '..');
const POLICY_JS = path.join(ROOT, 'scripts', 'lib', 'data-class-policy.js');
const RAIL = path.join(ROOT, 'scripts', 'dispatch-hetero.sh');

// Scratch base with a fallback chain: some dispatch sandboxes mount /tmp read-only, so an
// explicit TMPDIR wins and a writable worktree-sibling scratch dir is the last resort.
function writableTmp(prefix) {
  const bases = [process.env.TMPDIR, os.tmpdir(), '/dev/shm', path.join(ROOT, '.scratch')];
  let lastErr;
  for (const base of bases) {
    if (!base) continue;
    try {
      fs.mkdirSync(base, { recursive: true });
      return fs.realpathSync(mkTestTmp(prefix, base));
    } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error('no writable scratch base');
}

const tmp = writableTmp('dcg-');
const HOME = writableTmp('dcg-home-');
// The acceptance command deliberately unsets the caller's TMPDIR; this test defines its own
// writable one — recognition materializes the expected repo under os.tmpdir() in-process.
process.env.TMPDIR = path.join(tmp, 'child-tmp');
const AUTOPILOT_HOME = path.join(HOME, '.autopilot');
fs.mkdirSync(AUTOPILOT_HOME, { recursive: true });
const LANES = path.join(tmp, 'lanes.json');
fs.writeFileSync(LANES, JSON.stringify({ lanes: {
  priv: { data_class: 'private', origin: 'manual' },
  open: { data_class: 'internal', origin: 'manual' },
} }));
const baseEnv = { ...process.env, HOME, AUTOPILOT_HOME, AUTOPILOT_DATA_CLASS_LANES_PATH: LANES, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce', TMPDIR: path.join(tmp, 'child-tmp') };
fs.mkdirSync(path.join(tmp, 'child-tmp'), { recursive: true });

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

test('rail wiring pin: fallback, shed pre-check, the normal route, and the exam-binding re-judgment all judge through _dc_check_lane', () => {
  const src = fs.readFileSync(RAIL, 'utf8');
  // TWO check-lane call sites, both inside _dc_check_lane (keyed on the helper's own param):
  // the judged repo, and — when it is a different clone — the repo the worktree opens on
  // (Fleet-Task 01MAHBT9BEX8VMXC7EX6PFTRMF). The 4 routes below are the 3 pre-existing call
  // sites plus the exam-binding fallback re-run (a binding miss drops the seed and re-judges
  // with the same args). exam-base must bind with the SAME repo args array.
  const laneCalls = src.match(/data-class-policy\.js" check-lane[^\n]*/g) || [];
  assert.strictEqual(laneCalls.length, 2);
  for (const line of laneCalls) assert.ok(line.includes('--prompt-file "$_dc_pf"'), `check-lane lives in _dc_check_lane: ${line}`);
  assert.strictEqual((src.match(/\$\(_dc_check_lane /g) || []).length, 4);
  assert.ok(src.includes('exam-base "${_DC_REPO_ARGS[@]}"'),
    'exam-base binds with the same repo args the lane gate judged, not an $EXAM-keyed second opinion');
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
  const gate = src.indexOf('_dc_check_lane "$_gate_prompt"');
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
  const env = { ...process.env, HOME, AUTOPILOT_HOME, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce', TMPDIR: path.join(tmp, 'child-tmp') };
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
  // Children get the test's own writable TMPDIR (the caller's is deliberately unset by the
  // acceptance command; the host /tmp can be read-only) and a pinned identity-free config so
  // commits do not depend on the ambient global git config or its hooks.
  return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, TMPDIR: path.join(tmp, 'child-tmp'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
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

// ---------------------------------------------------------------------------
// Exam recognition by recomputation (Fleet-Task 01MAH82PRW68M4845QN8QNNDS3). With
// AUTOPILOT_EXAM_ADMIN_SEED set, check-lane regenerates the expected exam repo from the seed
// alone and recognizes the --repo-dir workdir only on a byte-exact match (placeholder source
// included when --placeholder-dir is given). Everything below runs against the real generator
// (evals/impl-eval-generator.js) and the real gate CLI; the negative controls at the bottom run
// mutant copies of scripts/lib/exam-repo-recompute.js with one comparison removed.
const { execFileSync } = require('node:child_process');
const generator = require('../../evals/impl-eval-generator');
const recompute = require('../../scripts/lib/exam-repo-recompute');
const precheck = require('../../scripts/lib/qualification-cn-precheck');

const EXAM_SEED = 'a'.repeat(64);
const EXAM_ENV = { ...REPO_ENV, AUTOPILOT_EXAM_ADMIN_SEED: EXAM_SEED };

function materializeCase(rootDir, seed) {
  const admin = generator.generateAdministration({ adminSeed: seed, oracleKey: recompute.GATE_ORACLE_KEY });
  const caseSpec = admin.trials[0].cases[0];
  const repoDir = path.join(rootDir, 'exam-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  generator.materializeExamRepo(caseSpec, repoDir);
  fs.mkdirSync(path.join(repoDir, '.impl-exam'), { recursive: true });
  const promptPath = path.join(repoDir, '.impl-exam', `prompt-${caseSpec.case_id}.txt`);
  // Form A (plain lane-headed case text); the wrapped form B is exercised by the e2e file.
  fs.writeFileSync(promptPath, `Lane: qualification-exam\n\n${caseSpec.prompt_text}`);
  precheck.markExamRepo(repoDir); // the CN gate (M0) needs this; recognition itself ignores it
  return { caseSpec, repoDir, promptPath };
}

function examRepoWithMutation(rootDir, mutate) {
  const { caseSpec, repoDir, promptPath } = materializeCase(path.join(rootDir, 'repo'), EXAM_SEED);
  mutate(repoDir, caseSpec);
  return { caseSpec, repoDir, promptPath };
}

const GITENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'impl-qualify', GIT_AUTHOR_EMAIL: 'impl-qualify@autopilot.invalid', GIT_COMMITTER_NAME: 'impl-qualify', GIT_COMMITTER_EMAIL: 'impl-qualify@autopilot.invalid' };
function gitArgs(dir, ...args) {
  execFileSync('git', ['-C', dir, ...args], { env: GITENV, stdio: 'ignore' });
}
// makePlaceholderSource mkdtemps INSIDE its parent, so the parent must exist first.
function placeholderIn(rootDir, name) {
  const dir = path.join(rootDir, name);
  fs.mkdirSync(dir, { recursive: true });
  return precheck.makePlaceholderSource(dir);
}

// (a-partial) CLI: seed + real exam workdir + placeholder source lets a restricted cloud model
// through on the registered qualification-exam lane; the e2e run through dispatch-hetero.sh
// (sentinel runner, seed absent from the runner env, swap refusals) lives in
// hooks/tests/exam-repo-gate-e2e.test.js.
test('exam repo recognized by recomputation: deepseek allowed on the recomputed qualification-exam lane', () => {
  const rootDir = fs.mkdtempSync(path.join(tmp, 'exam-ok-'));
  const { repoDir, promptPath } = materializeCase(rootDir, EXAM_SEED);
  const placeholder = precheck.makePlaceholderSource(rootDir);
  const args = ['--prompt-file', promptPath, '--repo-dir', repoDir, '--placeholder-dir', placeholder, '--engine', DS];
  assert.strictEqual(check(args, EXAM_ENV).status, 0, 'recognized exam repo allows deepseek');
  assert.strictEqual(check(args, REPO_ENV).status, 3, 'red control: without the seed the same call is refused (this is the develop behaviour)');
  assert.match(check(args, REPO_ENV).stderr, /data-class-lane/);
  assert.strictEqual(check(['--prompt-file', promptPath, '--repo-dir', repoDir, '--placeholder-dir', placeholder, '--engine', 'codex'], EXAM_ENV).status, 0, 'codex keeps working');
  // A brief that does not render to any case's prompt is not recognized even with the seed.
  const fake = path.join(rootDir, 'fake-prompt.txt');
  fs.writeFileSync(fake, 'Lane: qualification-exam\n\nnot a real case prompt\n');
  assert.strictEqual(check(['--prompt-file', fake, '--repo-dir', repoDir, '--engine', DS], EXAM_ENV).status, 3, 'unmatched prompt: repo stays private');
});

// (b) a normal private repo whose brief self-declares the exam lane: the seed must not turn the
// private-repo refusal off (the brief lane is internal, the repo side stays private, repo wins).
test('private repo with a self-declared qualification-exam brief is still refused with the seed set', () => {
  const repo = mkRepo('repo-exam-brief-private', null);
  const b = briefFile('brief-selfdeclared-exam.md', 'qualification-exam');
  assert.strictEqual(check(['--prompt-file', b, '--repo-dir', repo, '--engine', DS], EXAM_ENV).status, 3, 'rc 3: private repo wins over the self-declared internal brief lane');
  assert.match(check(['--prompt-file', b, '--repo-dir', repo, '--engine', DS], EXAM_ENV).stderr, /repo/, 'refusal names the repo side');
});

// (c) non-exam repos and imitation placeholders stay refused with the seed set.
test('a plain repo with no remote and imitation placeholders are refused with the seed set', () => {
  const rootDir = fs.mkdtempSync(path.join(tmp, 'exam-imit-'));
  const repo = mkRepo('repo-plain-noremote-examseed', null);
  assert.strictEqual(check(['--repo-dir', repo, '--engine', DS], EXAM_ENV).status, 3, 'plain repo: refused');
  const { repoDir, promptPath } = materializeCase(path.join(rootDir, 'repo'), EXAM_SEED);
  const imitate = (name, fn) => {
    const dir = placeholderIn(rootDir, name);
    fn(dir);
    return check(['--prompt-file', promptPath, '--repo-dir', repoDir, '--placeholder-dir', dir, '--engine', DS], EXAM_ENV).status;
  };
  assert.strictEqual(imitate('extra-file', (d) => fs.writeFileSync(path.join(d, 'extra.txt'), 'x\n')), 3, 'placeholder with an extra file: refused');
  assert.strictEqual(imitate('extra-commit', (d) => gitArgs(d, 'commit', '-qm', 'born')), 3, 'placeholder with a commit (HEAD born): refused');
  assert.strictEqual(imitate('one-byte', (d) => fs.writeFileSync(path.join(d, 'a.txt'), 'synthetic placeholder source holding a few unrelated words only for the exam gat\n')), 3, 'placeholder with a one-byte diff: refused');
  const includeDir = placeholderIn(rootDir, 'include');
  fs.appendFileSync(path.join(includeDir, '.git', 'config'), '[include]\n\tpath = config2\n');
  assert.strictEqual(check(['--prompt-file', promptPath, '--repo-dir', repoDir, '--placeholder-dir', includeDir, '--engine', DS], EXAM_ENV).status, 3, 'placeholder with an include in config: refused');
  const altDir = placeholderIn(rootDir, 'alternates');
  fs.mkdirSync(path.join(altDir, '.git', 'objects', 'info'), { recursive: true });
  fs.writeFileSync(path.join(altDir, '.git', 'objects', 'info', 'alternates'), '/somewhere/else\n');
  assert.strictEqual(check(['--prompt-file', promptPath, '--repo-dir', repoDir, '--placeholder-dir', altDir, '--engine', DS], EXAM_ENV).status, 3, 'placeholder with alternates: refused');
});

// (d) private content smuggled into the exam repo or the placeholder: every shape stays refused.
test('private files in the exam repo or the placeholder are refused at every shape', () => {
  const rootDir = fs.mkdtempSync(path.join(tmp, 'exam-priv-'));
  const mk = (name, mutate) => examRepoWithMutation(path.join(rootDir, name), mutate);
  const refuse = (name, mutate, why) => {
    const { repoDir, promptPath } = mk(name, mutate);
    const r = check(['--prompt-file', promptPath, '--repo-dir', repoDir, '--engine', DS], EXAM_ENV);
    assert.strictEqual(r.status, 3, `${name}: ${why}`);
    return r;
  };
  refuse('d1-untracked', (repoDir) => fs.writeFileSync(path.join(repoDir, '.impl-exam', 'private.txt'), 'private\n'), 'untracked private file under .impl-exam');
  refuse('d2-rename', (repoDir, caseSpec) => {
    const [first] = Object.keys(caseSpec.repo_files);
    fs.renameSync(path.join(repoDir, first), path.join(repoDir, `${first}.moved`));
  }, 'tracked file renamed');
  refuse('d3-one-byte', (repoDir, caseSpec) => {
    const first = Object.keys(caseSpec.repo_files)[0];
    fs.writeFileSync(path.join(repoDir, first), caseSpec.repo_files[first].slice(0, -1) + 'X');
  }, 'tracked content changed by one byte');
  refuse('d4-extra-commit', (repoDir) => {
    fs.writeFileSync(path.join(repoDir, 'private.txt'), 'private\n');
    gitArgs(repoDir, 'add', '-A');
    gitArgs(repoDir, 'commit', '-qm', 'extra');
  }, 'extra commit holding a private file');
  refuse('d5-extra-ref', (repoDir) => gitArgs(repoDir, 'branch', 'private-side-branch'), 'extra ref');
  // Private file in the placeholder: the --placeholder-dir half refuses the run too.
  const { repoDir, promptPath } = materializeCase(path.join(rootDir, 'repo'), EXAM_SEED);
  const dirtyPlaceholder = placeholderIn(rootDir, 'ph');
  fs.writeFileSync(path.join(dirtyPlaceholder, 'extra.txt'), 'private\n');
  assert.strictEqual(check(['--prompt-file', promptPath, '--repo-dir', repoDir, '--placeholder-dir', dirtyPlaceholder, '--engine', DS], EXAM_ENV).status, 3, 'placeholder holding a private file: refused');
  assert.strictEqual(check(['--prompt-file', promptPath, '--repo-dir', repoDir, '--engine', DS], EXAM_ENV).status, 0, 'same repo without --placeholder-dir: workdir alone still decides');
});

// Negative controls (red then green): a temp copy of exam-repo-recompute.js with ONE comparison
// removed must let the matching broken fixture through, while the shipped module refuses it.
// The mutant lives in a throwaway dir (its in-lib requires rewritten to absolute paths) and is
// never shipped. Mutant output is asserted non-empty.
function loadMutant(replaceFrom, replaceTo) {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'exam-repo-recompute.js'), 'utf8');
  assert.ok(src.includes(replaceFrom), `mutation target found: ${replaceFrom}`);
  const mutated = src
    .replace(replaceFrom, replaceTo)
    .replaceAll("require('../../evals/impl-eval-generator.js')", `require(${JSON.stringify(path.join(ROOT, 'evals', 'impl-eval-generator.js'))})`)
    .replaceAll("require('./qualification-cn-precheck')", `require(${JSON.stringify(path.join(ROOT, 'scripts', 'lib', 'qualification-cn-precheck.js'))})`)
    .replaceAll("require('./cn-clean-sandbox-brief')", `require(${JSON.stringify(path.join(ROOT, 'scripts', 'lib', 'cn-clean-sandbox-brief.js'))})`);
  const dir = fs.mkdtempSync(path.join(tmp, 'mutant-'));
  const file = path.join(dir, 'exam-repo-recompute.mutant.js');
  fs.writeFileSync(file, mutated);
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(file);
}

test('negative control: dropping the root-commit comparison lets a drifted exam repo through (red) while the shipped line refuses it (green)', () => {
  // Fixture: the single commit is amended to a different message (same tree, same ref set, one
  // commit) — the only difference from the expected repo is the root commit sha, so the removed
  // line is the decisive defence for this shape.
  const rootDir = fs.mkdtempSync(path.join(tmp, 'nc-root-'));
  const { repoDir, promptPath } = materializeCase(path.join(rootDir, 'repo'), EXAM_SEED);
  gitArgs(repoDir, 'commit', '--amend', '-qm', 'exam base (drifted)');
  const real = recompute.recognizeExamWorkdir({ repoDir, promptFile: promptPath, adminSeed: EXAM_SEED });
  assert.strictEqual(real.ok, false, 'green: shipped module refuses the drifted repo');
  assert.strictEqual(real.reason, 'root_commit_mismatch');
  const mutant = loadMutant('actualCommit !== expected.commit', 'false');
  const red = mutant.recognizeExamWorkdir({ repoDir, promptFile: promptPath, adminSeed: EXAM_SEED });
  assert.ok(red && red.ok === true, `red: mutant with the root-commit line removed recognizes the drifted repo (${red && red.reason})`);
});

test('negative control: dropping the untracked allow-list lets a private untracked file through (red) while the shipped line refuses it (green)', () => {
  const rootDir = fs.mkdtempSync(path.join(tmp, 'nc-untracked-'));
  const { repoDir, promptPath } = examRepoWithMutation(path.join(rootDir, 'repo'), (repoDir) => {
    fs.writeFileSync(path.join(repoDir, '.impl-exam', 'private.txt'), 'private\n');
  });
  const real = recompute.recognizeExamWorkdir({ repoDir, promptFile: promptPath, adminSeed: EXAM_SEED });
  assert.strictEqual(real.ok, false, 'green: shipped module refuses the private untracked file');
  assert.strictEqual(real.reason, 'untracked_files');
  const mutant = loadMutant('untracked.length !== 1 || untracked[0] !== promptRel', 'false');
  const red = mutant.recognizeExamWorkdir({ repoDir, promptFile: promptPath, adminSeed: EXAM_SEED });
  assert.ok(red && red.ok === true, `red: mutant with the untracked line removed recognizes the repo (${red && red.reason})`);
});
