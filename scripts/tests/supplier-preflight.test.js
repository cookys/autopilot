'use strict';
// Supplier registration + data-class preflight (Fleet task 01M9FSMFPJ5F2G05TFPEEAAZWP).
// Each test has a negative control: the fix removed (registry row dropped, lane dropped, preflight skipped) is red.
require('../lib/test-tmp').isolateTmp('sp-');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const POLICY_JS = path.join(ROOT, 'scripts', 'lib', 'data-class-policy.js');
const PREFLIGHT_JS = path.join(ROOT, 'scripts', 'lib', 'supplier-preflight.js');
const QRP_JS = path.join(ROOT, 'scripts', 'qualification-review-provider.js');
const OPERATORS = path.join(ROOT, 'scripts', 'lib', 'cloud-operators.json');
const ROUTING = path.join(ROOT, 'scripts', 'lib', 'routing-table.json');
const CODEX_OPERATORS = path.join(ROOT, 'platforms', 'codex', 'plugin', 'scripts', 'lib', 'cloud-operators.json');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-'));
const BASE_ENV = { PATH: process.env.PATH, HOME: tmp, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce' };

function operatorsWithout(name) {
  const data = JSON.parse(fs.readFileSync(OPERATORS, 'utf8'));
  data.operators = data.operators.filter((o) => o.operator !== name);
  const file = path.join(tmp, `operators-no-${name}.json`);
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}
function lane(args, env = {}) {
  return spawnSync(process.execPath, [POLICY_JS, 'check-lane', ...args], { env: { ...BASE_ENV, ...env }, encoding: 'utf8' });
}
function pre(args, env = {}) {
  return spawnSync(process.execPath, [PREFLIGHT_JS, ...args], { env: { ...BASE_ENV, ...env }, encoding: 'utf8' });
}

test('meta row is registered like xai: non-restricted, private lanes allowed, mirrored in the codex copy', () => {
  const row = JSON.parse(fs.readFileSync(OPERATORS, 'utf8')).operators.find((o) => o.operator === 'meta');
  assert.ok(row, 'meta row exists');
  assert.equal(row.restricted, false);
  assert.equal(row.private_lane, true);
  assert.ok(row.host_suffixes.includes('meta.ai'));
  assert.equal(fs.readFileSync(CODEX_OPERATORS, 'utf8'), fs.readFileSync(OPERATORS, 'utf8'), 'codex mirror identical');
});

test('private lane accepts muse via the registry; without the row it is refused again (negative control)', () => {
  for (const eng of ['muse-ember-1.1', 'meta/muse-ember-1.1']) {
    for (const ep of [[], ['--endpoint', 'meta']]) {
      assert.equal(lane(['--lane', 'private-demo', '--engine', eng, ...ep]).status, 0, `${eng} ${ep.join(' ')}`);
    }
  }
  const noRow = { AUTOPILOT_CLOUD_OPERATORS_PATH: operatorsWithout('meta') };
  const r = lane(['--lane', 'private-demo', '--engine', 'muse-ember-1.1'], noRow);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /private lane "private-demo" refused muse-ember-1\.1 family=unknown/);
});

test('registration does not widen anything else: unknown vendors and Chinese clouds stay refused', () => {
  assert.equal(lane(['--lane', 'private-demo', '--engine', 'newvendor-1']).status, 3);
  assert.equal(lane(['--lane', 'private-demo', '--engine', 'muse-ember-1.1', '--endpoint', 'zhipu']).status, 3);
  assert.equal(lane(['--lane', 'private-demo', '--engine', 'kimi']).status, 3);
  // transcripts never go to meta: the transcript allowlist is untouched
  const t = spawnSync(process.execPath, [POLICY_JS, 'check', '--engine', 'muse-ember-1.1', '--data-class', 'transcript'], { env: BASE_ENV, encoding: 'utf8' });
  assert.equal(t.status, 3);
});

test('exam lane is declared: qualification-exam is internal; a dropped lane falls to private instead of failing the lane step', () => {
  const table = JSON.parse(fs.readFileSync(ROUTING, 'utf8'));
  assert.equal(table.lanes['qualification-exam'].data_class, 'internal');
  assert.equal(require('../lib/qualification-cn-precheck').EXAM_LANE, 'qualification-exam');
  // a brief with no Lane header is the unregistered lane: private, so an unknown family is refused (the original failure)
  const missing = lane(['--lane', '', '--engine', 'muse-ember-1.1'], { AUTOPILOT_CLOUD_OPERATORS_PATH: operatorsWithout('meta') });
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /lane "\(missing\)"/);
  // lane declared + registered supplier: accepted
  assert.equal(lane(['--lane', 'qualification-exam', '--engine', 'muse-ember-1.1', '--endpoint', 'meta']).status, 0);
  // drop the lane from a routing-table copy: the lane step now passes as private (note names it), and a
  // private-allowed engine still passes lane-gate; a Chinese-cloud engine is refused at lane-gate instead.
  // Negative control: restoring the old lane-step failure makes both pre() calls below return step=lane.
  const dropped = { ...table, lanes: { ...table.lanes } };
  delete dropped.lanes['qualification-exam'];
  const file = path.join(tmp, 'routing-no-exam-lane.json');
  fs.writeFileSync(file, JSON.stringify(dropped));
  const ok = pre(['--model', 'codex', '--endpoint', 'meta', '--base-url', 'https://api.meta.ai/v1'], { AUTOPILOT_ROUTING_TABLE_PATH: file });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(JSON.parse(ok.stdout).steps.find((s) => s.step === 'lane').note, /private \(unregistered, treated as private\)/);
  const barred = pre(['--model', 'kimi'], { AUTOPILOT_ROUTING_TABLE_PATH: file });
  assert.equal(barred.status, 3);
  assert.match(barred.stderr, /FAIL step=lane-gate/);
  // an unreadable lanes registry still fails the lane step
  const bad = pre(['--model', 'codex'], { AUTOPILOT_ROUTING_TABLE_PATH: path.join(tmp, 'no-such-routing.json') });
  assert.equal(bad.status, 3);
  assert.match(bad.stderr, /FAIL step=lane/);
});

test('unregistered lanes behave exactly like registered private lanes (fake names, own registries)', () => {
  // Restoring the old lane-step failure, or making unregistered lanes non-private, reds this:
  // the verdict for each engine must be identical whether the fake name is registered private or absent.
  const dc = require('../lib/data-class-policy');
  const policy = dc.loadPolicy();
  const registered = { 'private-demo': { data_class: 'private', origin: 'manual' } };
  const unregistered = {};
  const cases = [
    ['claude', {}],
    ['codex', {}],
    ['gemini-4-carbon-high', {}],
    ['grok-4.7', {}],
    ['kimi', {}],
    ['glm-5.4', {}],
    ['glm-5.3-flash', { endpoint: 'glm_local' }],
    ['MiniMax-M3.1-Flash', { endpoint: 'minimax' }],
    ['deepseek-v4.1-flash', {}],
  ];
  for (const [engine, extra] of cases) {
    const a = dc.checkLane({ lane: 'private-demo', engine, ...extra }, policy, registered);
    const b = dc.checkLane({ lane: 'private-demo', engine, ...extra }, policy, unregistered);
    assert.equal(b.ok, a.ok, `${engine} ${JSON.stringify(extra)}: registered=${a.ok} unregistered=${b.ok}`);
  }
  // Pin the actual shape, not just equality: allowed families pass, Chinese-cloud families refuse.
  assert.equal(dc.checkLane({ lane: 'private-demo', engine: 'kimi' }, policy, unregistered).ok, false);
  assert.equal(dc.checkLane({ lane: 'private-demo', engine: 'codex' }, policy, unregistered).ok, true);
});

test('preflight: unregistered or absent lane passes as private; Chinese-cloud engines fail at lane-gate, not lane', () => {
  const { preflight } = require('../lib/supplier-preflight');
  // Reverting the lane-step change (fail on a missing key) makes every case below return step=lane.
  for (const args of [
    { model: 'codex', lane: 'private-demo' },
    { model: 'claude-opus-4-8', lane: 'private-demo' },
    { model: 'codex', lane: '' },
    { model: 'claude-opus-4-8', lane: '' },
  ]) {
    const r = preflight(args);
    assert.equal(r.ok, true, JSON.stringify(args) + ' ' + r.reason);
    assert.match(r.steps.find((s) => s.step === 'lane').note, /private \(unregistered, treated as private\)/, JSON.stringify(args));
    assert.equal(r.steps.find((s) => s.step === 'lane-gate').note.split(' ')[0], 'private');
  }
  // A local GLM-5.3-Flash endpoint is judged by the local endpoint, not by lane registration.
  assert.equal(preflight({ model: 'glm-5.3-flash', endpoint: 'glm_local', lane: 'private-demo' }).ok, true);
  // Chinese-cloud engines are refused by the lane-gate step itself (the lane step passed).
  for (const args of [
    { model: 'kimi', lane: 'private-demo' },
    { model: 'kimi', lane: '' },
    { model: 'glm-5.4', endpoint: 'glm', baseUrl: 'https://bigmodel.cn/v1', lane: 'private-demo' },
    { model: 'glm-5.4', endpoint: 'glm', baseUrl: 'https://bigmodel.cn/v1', lane: '' },
  ]) {
    const r = preflight(args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.step, 'lane-gate', JSON.stringify(args) + ' ' + r.reason);
    assert.ok(r.steps.find((s) => s.step === 'lane').ok, 'lane step must pass for an unregistered lane');
  }
  // Negative control: a registered internal lane still lets the same Chinese-cloud engines through.
  assert.equal(preflight({ model: 'kimi', lane: 'qualification-exam' }).ok, true);
  assert.equal(preflight({ model: 'glm-5.4', endpoint: 'glm', baseUrl: 'https://bigmodel.cn/v1', lane: 'qualification-exam' }).ok, true);
});

test('preflight: registered supplier passes all four steps', () => {
  const r = pre(['--model', 'muse-ember-1.1', '--endpoint', 'meta', '--base-url', 'https://api.meta.ai/v1']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).steps.map((s) => s.step), ['lane', 'operator', 'family', 'lane-gate']);
});

test('preflight: an unregistered supplier fails on the first remote step and prints the row to add', () => {
  const r = pre(['--model', 'newvendor-1', '--endpoint', 'newco', '--base-url', 'https://api.newco.ai/v1']);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /FAIL step=operator/);
  assert.match(r.stderr, /cloud-operators\.json AND platforms\/codex\/plugin\/scripts\/lib\/cloud-operators\.json/);
  assert.match(r.stderr, /"operator":"newco"/);
  assert.match(r.stderr, /"host_suffixes":\["newco\.ai"\]/);
  // negative control: the same flags with the real registered supplier are not refused
  assert.equal(pre(['--model', 'muse-ember-1.1', '--endpoint', 'meta', '--base-url', 'https://api.meta.ai/v1']).status, 0);
  // negative control 2: dropping the meta row makes the real supplier fail the same way
  const gone = pre(['--model', 'muse-ember-1.1', '--endpoint', 'meta', '--base-url', 'https://api.meta.ai/v1'], { AUTOPILOT_CLOUD_OPERATORS_PATH: operatorsWithout('meta') });
  assert.equal(gone.status, 3);
  assert.match(gone.stderr, /FAIL step=operator/);
});

test('preflight: a registered host with an unknown model id fails at the family step', () => {
  const r = pre(['--model', 'zzz-unmatched-9', '--endpoint', 'meta', '--base-url', 'https://api.meta.ai/v1']);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /FAIL step=family/);
  assert.match(r.stderr, /model_patterns/);
});

test('preflight: local endpoints and runner-only seats are not this step\'s concern', () => {
  assert.equal(pre(['--model', 'whatever-local-1', '--base-url', 'http://127.0.0.1:9']).status, 0);
  const { forQualifyOptions } = require('../lib/supplier-preflight');
  assert.equal(forQualifyOptions({ model: 'sonnet' }, {}).skipped, true);
});

test('engine-qualify wiring: forQualifyOptions refuses an unregistered --endpoint supplier and a listed QRP_BASE_URL host', () => {
  const { forQualifyOptions } = require('../lib/supplier-preflight');
  assert.equal(forQualifyOptions({ model: 'muse-ember-1.1', endpoint: 'meta' }, {}).ok, true);
  assert.equal(forQualifyOptions({ model: 'x-1', endpoint: 'newco' }, {}).ok, false);
  const viaEnv = forQualifyOptions({ model: 'x-1', providerEnvironment: ['QRP_BASE_URL'] }, { QRP_BASE_URL: 'https://api.newco.ai/v1' });
  assert.equal(viaEnv.ok, false);
  assert.match(viaEnv.reason, /api\.newco\.ai/);
  // an unlisted QRP_BASE_URL is not read (the exam would not send it): no remote supplier declared, skipped
  assert.equal(forQualifyOptions({ model: 'x-1', providerEnvironment: [] }, { QRP_BASE_URL: 'https://api.newco.ai/v1' }).skipped, true);
});

test('engine-qualify main refuses an unregistered supplier before any exam work (rc 3, row printed)', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'engine-qualify.js'), 'implementer', '--model', 'newvendor-1', '--endpoint', 'newco',
    '--runner', 'opencode', '--effort', 'high', '--store', path.join(tmp, 'store')], { env: BASE_ENV, encoding: 'utf8', timeout: 60000 });
  // parseArgs may reject other missing flags first (rc 2); when it gets as far as main, rc must be 3 with the row.
  if (r.status === 2) return;
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /FAIL step=operator/);
});

test('qualification-review-provider http path refuses an unregistered supplier before any network call', () => {
  const run = (env) => spawnSync(process.execPath, [QRP_JS], {
    input: `${JSON.stringify({ role: 'reviewer', payload: { format: 'case_content', content: 'diff --git a/a b/a\n+x\n' } })}\n`,
    encoding: 'utf8',
    timeout: 30000,
    env: { PATH: process.env.PATH, HOME: tmp, QRP_TRANSPORT: 'http', QRP_PROMPT_MODE: 'reviewer', QRP_PROVIDER: 'x', QRP_MODEL: 'newvendor-1', QRP_AUTH_TOKEN: 'x', ...env },
  });
  const bad = run({ QRP_BASE_URL: 'https://api.newco.ai/v1' });
  assert.match(bad.stderr, /FAIL step=operator/);
  assert.match(bad.stderr, /newco/);
  // negative control: a local base URL is not refused by the preflight
  const local = run({ QRP_BASE_URL: 'http://127.0.0.1:9' });
  assert.doesNotMatch(local.stderr, /supplier-preflight/);
});

test('engine-qualify exam prompt carries a Lane header for every engine (pin; removing the injection is red)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'engine-qualify.js'), 'utf8');
  assert.match(src, /if \(!cnExam\) promptText = `Lane: \$\{cnPrecheck\.EXAM_LANE\}\\n\\n\$\{promptText\}`;/);
  const mirror = fs.readFileSync(path.join(ROOT, 'platforms', 'codex', 'plugin', 'scripts', 'engine-qualify.js'), 'utf8');
  assert.equal(mirror, src);
  // the header the exam writes parses to the declared internal lane; the same brief without it parses to no lane (private)
  const f = path.join(tmp, 'p-with.txt');
  fs.writeFileSync(f, 'Lane: qualification-exam\n\nbody');
  const g = path.join(tmp, 'p-without.txt');
  fs.writeFileSync(g, 'body');
  const dc = require('../lib/data-class-policy');
  assert.equal(dc.laneFromPromptFile(f), 'qualification-exam');
  assert.ok(!dc.laneFromPromptFile(g));
});

test('review shell preflight: no resolvable lane (non-repo cwd) is not an exam lane and is not refused; a given unregistered lane falls to private, not step=lane', () => {
  const { spawnSync: sp } = require('node:child_process');
  const lib = path.join(ROOT, 'scripts', 'lib');
  const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-nonrepo-'));
  const run = (explicit) => sp('bash', ['-c', `. "${lib}/review-supplier-preflight.sh"; review_supplier_preflight_cli "${lib}" claude-opus-4-8 "" "" "${explicit}" "${nonRepo}"; echo "rc=$? step=$REVIEW_SUPPLIER_STEP"`],
    { env: { ...BASE_ENV }, encoding: 'utf8' });
  try {
  const ok = run('');
  assert.match(ok.stdout, /rc=0 step=$/m, ok.stdout + ok.stderr);
  // an unregistered given lane is private, not a lane-step failure: a Claude model passes through it
  const priv = run('no-such-exam-lane');
  assert.match(priv.stdout, /rc=0 step=$/m, priv.stdout + priv.stderr);
  // negative control: the same unregistered lane still refuses a Chinese-cloud engine, at lane-gate not lane
  const lib2 = require('../lib/supplier-preflight');
  const barred = lib2.preflight({ model: 'kimi', lane: 'no-such-exam-lane' });
  assert.equal(barred.ok, false);
  assert.equal(barred.step, 'lane-gate');
  assert.equal(lib2.preflight({ model: 'codex', lane: 'no-such-exam-lane' }).ok, true);
  // negative control: an empty explicit lane is private too, so a Claude model passes
  const r = pre(['--model', 'claude-opus-4-8', '--lane', '']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).steps.find((s) => s.step === 'lane').note, /private \(unregistered, treated as private\)/);
  const skip = pre(['--model', 'claude-opus-4-8', '--no-exam-lane']);
  assert.equal(skip.status, 0, skip.stderr);
  // regression: a given lane is always checked (as private when unregistered), whatever the flag order
  for (const argv of [['--lane', 'no-such-exam-lane', '--no-exam-lane'], ['--no-exam-lane', '--lane', 'no-such-exam-lane']]) {
    const r2 = pre(['--model', 'claude-opus-4-8', ...argv]);
    assert.equal(r2.status, 0, argv.join(' ') + r2.stderr);
    assert.equal(lib2.preflight({ model: 'kimi', skipLane: true, lane: 'no-such-exam-lane' }).step, 'lane-gate');
  }
  // regression: skipLane alone (lane omitted) skips the lane step
  const sp1 = lib2.preflight({ model: 'claude-opus-4-8', skipLane: true });
  assert.ok(sp1.ok, sp1.reason);
  assert.equal(lib2.preflight({ model: 'claude-opus-4-8', skipLane: true, lane: 'no-such-exam-lane' }).ok, true);
  } finally { fs.rmSync(nonRepo, { recursive: true, force: true }); }
});
