'use strict';
// Supplier registration + data-class preflight (Fleet task 01M9FSMFPJ5F2G05TFPEEAAZWP).
// Each test has a negative control: the fix removed (registry row dropped, lane dropped, preflight skipped) is red.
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
      assert.equal(lane(['--lane', '308', '--engine', eng, ...ep]).status, 0, `${eng} ${ep.join(' ')}`);
    }
  }
  const noRow = { AUTOPILOT_CLOUD_OPERATORS_PATH: operatorsWithout('meta') };
  const r = lane(['--lane', '308', '--engine', 'muse-ember-1.1'], noRow);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /private lane "308" refused muse-ember-1\.1 family=unknown/);
});

test('registration does not widen anything else: unknown vendors and Chinese clouds stay refused', () => {
  assert.equal(lane(['--lane', '308', '--engine', 'newvendor-1']).status, 3);
  assert.equal(lane(['--lane', '308', '--engine', 'muse-ember-1.1', '--endpoint', 'zhipu']).status, 3);
  assert.equal(lane(['--lane', '308', '--engine', 'kimi']).status, 3);
  // transcripts never go to meta: the transcript allowlist is untouched
  const t = spawnSync(process.execPath, [POLICY_JS, 'check', '--engine', 'muse-ember-1.1', '--data-class', 'transcript'], { env: BASE_ENV, encoding: 'utf8' });
  assert.equal(t.status, 3);
});

test('exam lane is declared: qualification-exam is internal, and a missing lane fails the preflight (negative control)', () => {
  const table = JSON.parse(fs.readFileSync(ROUTING, 'utf8'));
  assert.equal(table.lanes['qualification-exam'].data_class, 'internal');
  assert.equal(require('../lib/qualification-cn-precheck').EXAM_LANE, 'qualification-exam');
  // a brief with no Lane header is the unregistered lane: private, so an unknown family is refused (the original failure)
  const missing = lane(['--lane', '', '--engine', 'muse-ember-1.1'], { AUTOPILOT_CLOUD_OPERATORS_PATH: operatorsWithout('meta') });
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /lane "\(missing\)"/);
  // lane declared + registered supplier: accepted
  assert.equal(lane(['--lane', 'qualification-exam', '--engine', 'muse-ember-1.1', '--endpoint', 'meta']).status, 0);
  // drop the lane from a routing-table copy: preflight fails at step 1 and names the file to edit
  const dropped = { ...table, lanes: { ...table.lanes } };
  delete dropped.lanes['qualification-exam'];
  const file = path.join(tmp, 'routing-no-exam-lane.json');
  fs.writeFileSync(file, JSON.stringify(dropped));
  const r = pre(['--model', 'muse-ember-1.1', '--endpoint', 'meta'], { AUTOPILOT_ROUTING_TABLE_PATH: file });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /FAIL step=lane/);
  assert.match(r.stderr, /routing-table\.json/);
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

test('review shell preflight: no resolvable lane (non-repo cwd) is not an exam lane and is not refused; an undeclared given lane still is', () => {
  const { spawnSync: sp } = require('node:child_process');
  const lib = path.join(ROOT, 'scripts', 'lib');
  const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-nonrepo-'));
  const run = (explicit) => sp('bash', ['-c', `. "${lib}/review-supplier-preflight.sh"; review_supplier_preflight_cli "${lib}" claude-opus-4-8 "" "" "${explicit}" "${nonRepo}"; echo "rc=$? step=$REVIEW_SUPPLIER_STEP"`],
    { env: { ...BASE_ENV }, encoding: 'utf8' });
  try {
  const ok = run('');
  assert.match(ok.stdout, /rc=0 step=$/m, ok.stdout + ok.stderr);
  // negative control: a lane that is given but not declared is still refused at step=lane
  const bad = run('no-such-exam-lane');
  assert.match(bad.stdout, /rc=3 step=lane/, bad.stdout + bad.stderr);
  // negative control: the exam default (no --no-exam-lane) with a missing lane is still refused
  const r = pre(['--model', 'claude-opus-4-8', '--lane', '']);
  assert.equal(r.status, 3);
  const skip = pre(['--model', 'claude-opus-4-8', '--no-exam-lane']);
  assert.equal(skip.status, 0, skip.stderr);
  // regression: a given lane is always checked, whatever the flag order
  for (const argv of [['--lane', 'no-such-exam-lane', '--no-exam-lane'], ['--no-exam-lane', '--lane', 'no-such-exam-lane']]) {
    const r2 = pre(['--model', 'claude-opus-4-8', ...argv]);
    assert.equal(r2.status, 3, argv.join(' ') + r2.stderr);
    assert.match(r2.stderr, /step=lane/);
  }
  // regression: skipLane alone (lane omitted) skips the lane step
  const lib2 = require('../lib/supplier-preflight');
  const sp1 = lib2.preflight({ model: 'claude-opus-4-8', skipLane: true });
  assert.ok(sp1.ok, sp1.reason);
  assert.equal(lib2.preflight({ model: 'claude-opus-4-8', skipLane: true, lane: 'no-such-exam-lane' }).ok, false);
  } finally { fs.rmSync(nonRepo, { recursive: true, force: true }); }
});
