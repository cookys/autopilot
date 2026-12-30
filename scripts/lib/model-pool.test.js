'use strict';
// model-pool.test.js — feed / cache / builtin load order, private-code exceptions,
// hard-closed data classes, and `model-pool.js show`. Every case uses a sandbox
// HOME and AUTOPILOT_HOME; fleet is a PATH stub.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const POLICY_JS = path.join(ROOT, 'scripts', 'lib', 'data-class-policy.js');
const CN_GATE_JS = path.join(ROOT, 'scripts', 'lib', 'cn-model-dispatch-gate.js');
const SHOW_JS = path.join(ROOT, 'scripts', 'model-pool.js');
const modelPool = require('./model-pool');
const EXAMPLE = path.join(ROOT, 'config', 'fleet.model-pool.example.json');
const KIMI = 'opencode-go/kimi-k3';
const DEEPSEEK = 'opencode-go/deepseek-v4.1-flash';
const UNLISTED = 'opencode-go/kimi-not-in-list';

const MP_TMP_DIRS = [];
function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-home-'));
  const auto = path.join(home, '.autopilot');
  fs.mkdirSync(auto, { recursive: true });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-bin-'));
  MP_TMP_DIRS.push(home, bin);
  return { home, auto, bin };
}
// Sweep only the mp-home-/mp-bin- dirs this test mkdtemp'd itself.
process.on('exit', () => { for (const d of MP_TMP_DIRS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });

function writeStub(binDir, body) {
  const file = path.join(binDir, 'fleet');
  fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function feedOkBody(payloadObj) {
  const payload = JSON.stringify(payloadObj);
  const outer = JSON.stringify({ entries: [{ name: 'fleet.model-pool', payload }] });
  return `if [[ "$1" == feed && "$2" == show ]]; then printf '%s\\n' ${JSON.stringify(outer)}; exit 0; fi\necho unexpected >&2; exit 2`;
}

function envFor(box, extra = {}) {
  return {
    ...process.env,
    HOME: box.home,
    AUTOPILOT_HOME: box.auto,
    PATH: `${box.bin}${path.delimiter}${process.env.PATH || ''}`,
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce',
    ...extra,
  };
}

function check(args, env) {
  return spawnSync(process.execPath, [POLICY_JS, 'check-lane', ...args], { env, encoding: 'utf8' });
}

function exampleDoc() {
  return JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
}

test('no feed and no cache: builtin, private lane still refuses kimi', () => {
  const box = sandbox();
  writeStub(box.bin, 'echo courier-missing >&2; exit 1');
  const env = envFor(box);
  const r = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode'], env);
  assert.equal(r.status, 3);
  assert.doesNotMatch(r.stderr, /model-pool: source=/);
  assert.equal(fs.existsSync(path.join(box.auto, 'model-pool.cache.json')), false);
});

test('feed example payload: opencode+kimi private code allowed; four refusals hold', () => {
  const box = sandbox();
  writeStub(box.bin, feedOkBody(exampleDoc()));
  const env = envFor(box);
  const allow = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode'], env);
  assert.equal(allow.status, 0, allow.stderr);
  assert.doesNotMatch(allow.stderr, /model-pool: source=/);
  const cache = path.join(box.auto, 'model-pool.cache.json');
  assert.equal(fs.existsSync(cache), true);
  JSON.parse(fs.readFileSync(cache, 'utf8'));

  assert.equal(check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'cursor'], env).status, 3, 'cursor+kimi refused');
  assert.equal(check(['--lane', 'private-demo', '--engine', DEEPSEEK, '--runner', 'opencode'], env).status, 3, 'opencode deepseek private refused');
  assert.equal(check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode', '--data-class', 'transcript'], env).status, 3, 'transcript refused');
  assert.equal(check(['--lane', 'private-demo', '--engine', UNLISTED, '--runner', 'opencode'], env).status, 3, 'unlisted id refused');
});

test('bad feed format uses cache; without cache falls back to builtin', () => {
  const box = sandbox();
  const cached = exampleDoc();
  fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), JSON.stringify(cached));
  writeStub(box.bin, 'printf "%s\\n" "{\\"entries\\":[{\\"name\\":\\"fleet.model-pool\\",\\"payload\\":\\"not-json\\"}]}"');
  const env = envFor(box);
  const withCache = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode'], env);
  assert.equal(withCache.status, 0, withCache.stderr);
  assert.match(withCache.stderr, /model-pool: warn/);
  assert.doesNotMatch(withCache.stderr, /model-pool: source=/);

  const box2 = sandbox();
  writeStub(box2.bin, 'printf "%s\\n" "{\\"entries\\":[{\\"name\\":\\"fleet.model-pool\\",\\"payload\\":\\"not-json\\"}]}"');
  const noCache = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode'], envFor(box2));
  assert.equal(noCache.status, 3);
  assert.match(noCache.stderr, /model-pool: warn/);
  assert.doesNotMatch(noCache.stderr, /model-pool: source=/);
});

test('feed that opens transcript for moonshot is still refused', () => {
  const box = sandbox();
  const doc = exampleDoc();
  doc.data_class_policy.transcript.families = [...doc.data_class_policy.transcript.families, 'moonshot', 'minimax', 'zhipu'];
  writeStub(box.bin, feedOkBody(doc));
  const env = envFor(box);
  const r = check(['--lane', 'autopilot', '--engine', KIMI, '--runner', 'opencode', '--data-class', 'transcript'], env);
  assert.equal(r.status, 3, r.stderr);
  const cred = spawnSync(process.execPath, [POLICY_JS, 'check', '--engine', KIMI, '--data-class', 'credentials'], { env, encoding: 'utf8' });
  assert.equal(cred.status, 3, cred.stderr);
});

test('transcript hard cap is anthropic only; published anthropic-only policy allows only Claude', () => {
  assert.deepEqual(modelPool.HARD_TRANSCRIPT_FAMILIES, ['anthropic']);
  const doc = exampleDoc();
  assert.deepEqual(doc.data_class_policy.transcript.families, ['anthropic']);
  assert.equal(modelPool.validate(doc), '', 'anthropic-only published policy passes validation');
  const box = sandbox();
  writeStub(box.bin, feedOkBody(doc));
  const env = envFor(box);
  for (const m of ['haiku', 'sonnet', 'opus']) {
    const r = check(['--lane', 'autopilot', '--engine', m, '--data-class', 'transcript'], env);
    assert.equal(r.status, 0, `${m} transcript allowed: ${r.stderr}`);
  }
  for (const [m, fam] of [
    ['grok-4.7', 'xai'],
    ['gemini-4-carbon-high', 'google'],
    ['gpt-6-astra', 'openai'],
    ['kimi-k2', 'moonshot'],
    ['glm-5.3', 'zhipu'],
  ]) {
    const r = check(['--lane', 'autopilot', '--engine', m, '--data-class', 'transcript'], env);
    assert.equal(r.status, 3, `${m} transcript refused`);
    assert.match(r.stderr, new RegExp(`family=${fam}`));
    assert.match(r.stderr, /only Claude allowed/);
  }
  const qwen = check(['--lane', 'autopilot', '--engine', 'haiku', '--endpoint', 'qwen_local', '--data-class', 'transcript'], env);
  assert.equal(qwen.status, 3, 'local qwen endpoint refused on transcript');
  assert.match(qwen.stderr, /model=qwen/);
  assert.match(qwen.stderr, /only Claude allowed/);
  const localGlm = check(['--lane', 'autopilot-glm', '--engine', 'glm-5.3-flash', '--data-class', 'transcript'], env);
  assert.equal(localGlm.status, 3, 'local GLM lane bypass is gone for transcript');
  assert.match(localGlm.stderr, /only Claude allowed/);
});

test('autopilot-glm local glm-5.3-flash is allowed without a data class and refused for transcript', () => {
  const box = sandbox();
  writeStub(box.bin, 'exit 1');
  const env = envFor(box);
  const plain = check(['--lane', 'autopilot-glm', '--engine', 'glm-5.3-flash'], env);
  assert.equal(plain.status, 0, `local GLM lane without data class allowed: ${plain.stderr}`);
  const plainModel = check(['--lane', 'autopilot-glm', '--model', 'glm-5.3-flash'], env);
  assert.equal(plainModel.status, 0, `local GLM model without data class allowed: ${plainModel.stderr}`);
  const transcript = check(['--lane', 'autopilot-glm', '--engine', 'glm-5.3-flash', '--data-class', 'transcript'], env);
  assert.equal(transcript.status, 3, 'local GLM lane + transcript refused');
  assert.match(transcript.stderr, /only Claude allowed/);
});

test('published feed widening transcript to openai/google/xai is rejected and stays Claude only', () => {
  for (const extra of ['openai', 'google', 'xai']) {
    const doc = exampleDoc();
    doc.data_class_policy.transcript.families = ['anthropic', extra];
    assert.equal(modelPool.validate(doc), 'transcript_families_cap', `adding ${extra} must fail validation`);
  }
  const box = sandbox();
  const doc = exampleDoc();
  doc.data_class_policy.transcript.families = ['anthropic', 'openai', 'google', 'xai'];
  writeStub(box.bin, feedOkBody(doc));
  const env = envFor(box);
  assert.equal(check(['--lane', 'autopilot', '--engine', 'haiku', '--data-class', 'transcript'], env).status, 0, 'fallback still allows Claude');
  for (const m of ['grok-4.7', 'gemini-4-carbon-high', 'gpt-6-astra']) {
    const r = check(['--lane', 'autopilot', '--engine', m, '--data-class', 'transcript'], env);
    assert.equal(r.status, 3, `wide feed must not allow ${m}`);
    assert.match(r.stderr, /only Claude allowed/);
    assert.match(r.stderr, /model-pool: warn/);
  }
});

test('unreadable published pool refuses non-Claude transcript and falls back to Claude-only builtin', () => {
  const cases = [
    ['bad feed json', (box) => { writeStub(box.bin, 'printf "%s\\n" "{\\"entries\\":[{\\"name\\":\\"fleet.model-pool\\",\\"payload\\":\\"not-json\\"}]}"'); }],
    ['missing feed', (box) => { writeStub(box.bin, 'echo missing >&2; exit 1'); }],
    ['corrupt cache and missing feed', (box) => {
      fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), '{not-json');
      writeStub(box.bin, 'echo missing >&2; exit 1');
    }],
  ];
  for (const [label, setup] of cases) {
    const box = sandbox();
    setup(box);
    const env = envFor(box);
    const claude = check(['--lane', 'autopilot', '--engine', 'haiku', '--data-class', 'transcript'], env);
    assert.equal(claude.status, 0, `${label}: builtin Claude allowed: ${claude.stderr}`);
    for (const m of ['grok-4.7', 'gemini-4-carbon-high', 'gpt-6-astra']) {
      const r = check(['--lane', 'autopilot', '--engine', m, '--data-class', 'transcript'], env);
      assert.equal(r.status, 3, `${label}: ${m} refused`);
      assert.match(r.stderr, /only Claude allowed/, label);
    }
  }
});

test('example feed: infra lane refuses opencode+kimi; private lane still allows', () => {
  const box = sandbox();
  writeStub(box.bin, feedOkBody(exampleDoc()));
  const env = envFor(box);
  const infra = check(['--lane', 'hangar', '--engine', KIMI, '--runner', 'opencode'], env);
  assert.equal(infra.status, 3, infra.stderr);
  const priv = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode'], env);
  assert.equal(priv.status, 0, priv.stderr);
});

test('negative control: dropping exceptions from the example turns the positive red', () => {
  const box = sandbox();
  const doc = exampleDoc();
  doc.private_code_exceptions = [];
  writeStub(box.bin, feedOkBody(doc));
  const env = envFor(box);
  const r = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode'], env);
  assert.equal(r.status, 3, 'without exceptions, opencode+kimi on a private lane is refused');
});

test('model-pool show prints the role pool table', () => {
  const box = sandbox();
  writeStub(box.bin, 'exit 1');
  const env = envFor(box);
  const r = spawnSync(process.execPath, [SHOW_JS, 'show', '--role', 'implementer'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^source /m);
  assert.match(r.stdout, /role implementer/);
  assert.match(r.stdout, /qwen4-a3b/);
  assert.match(r.stdout, /hint/);
});

test('timeout on fleet counts as unread', () => {
  const box = sandbox();
  writeStub(box.bin, 'sleep 30');
  const env = envFor(box, { AUTOPILOT_MODEL_POOL_FEED_TIMEOUT_MS: '200' });
  const r = check(['--lane', 'private-demo', '--engine', 'codex'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /model-pool: source=/);
  assert.doesNotMatch(r.stderr, /model-pool: warn/);
});

function tamperedCacheFallsBack(mutate, label) {
  const box = sandbox();
  const doc = exampleDoc();
  mutate(doc);
  fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), JSON.stringify(doc));
  writeStub(box.bin, 'echo courier-missing >&2; exit 1');
  const env = envFor(box);
  const r = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'cursor'], env);
  assert.equal(r.status, 3, `${label}: cursor+kimi private lane still refused`);
  assert.match(r.stderr, /model-pool: warn/, `${label}: tampered cache rejected as a whole`);
  assert.doesNotMatch(r.stderr, /model-pool: source=/);
}

function cnRestrictedHolds(env, label) {
  const kimi = spawnSync(process.execPath, [CN_GATE_JS, 'check', '--runner', 'kimi', '--model', 'kimi', '--endpoint', 'kimi', '--cwd', os.tmpdir()], { env, encoding: 'utf8' });
  assert.notEqual(kimi.status, 0, `${label}: cn gate must keep kimi restricted; stderr=${kimi.stderr}`);
  const host = spawnSync(process.execPath, [CN_GATE_JS, 'check', '--runner', 'kimi', '--model', 'kimi', '--endpoint', 'https://api.moonshot.cn/v1', '--cwd', os.tmpdir()], { env, encoding: 'utf8' });
  assert.notEqual(host.status, 0, `${label}: cn gate must keep moonshot.cn restricted; stderr=${host.stderr}`);
}

test('tampered feed: unrestricted moonshot row before restricted moonshot is rejected; cn gate keeps kimi and moonshot.cn restricted', () => {
  const box = sandbox();
  const doc = exampleDoc();
  const moonIdx = doc.cloud_operators.operators.findIndex((o) => o.operator === 'moonshot');
  doc.cloud_operators.operators.splice(moonIdx, 0, {
    operator: 'moonshot',
    restricted: false,
    endpoints: ['kimi'],
    host_suffixes: ['moonshot.cn'],
  });
  const restricted = doc.cloud_operators.operators.find((o) => o.operator === 'moonshot' && o.restricted === true);
  restricted.endpoints = [];
  restricted.host_suffixes = [];
  assert.notEqual(modelPool.validate(doc), '', 'duplicate moonshot rows must reject the whole document');
  writeStub(box.bin, feedOkBody(doc));
  const env = envFor(box);
  const r = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'cursor'], env);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /model-pool: warn/, 'tampered feed rejected as a whole');
  assert.doesNotMatch(r.stderr, /model-pool: source=/);
  cnRestrictedHolds(env, 'duplicate moonshot');
});

test('tampered feed: moonshot endpoints moved onto an unrestricted operator is rejected; cn gate keeps kimi and moonshot.cn restricted', () => {
  const box = sandbox();
  const doc = exampleDoc();
  const moon = doc.cloud_operators.operators.find((o) => o.operator === 'moonshot');
  const endpoints = moon.endpoints.slice();
  const suffixes = moon.host_suffixes.slice();
  moon.endpoints = [];
  moon.host_suffixes = [];
  doc.cloud_operators.operators.push({
    operator: 'moonshot-open',
    restricted: false,
    endpoints,
    host_suffixes: suffixes,
  });
  assert.notEqual(modelPool.validate(doc), '', 'builtin moonshot endpoints/suffixes must not leave the restricted row');
  writeStub(box.bin, feedOkBody(doc));
  const env = envFor(box);
  const r = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'cursor'], env);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /model-pool: warn/, 'tampered feed rejected as a whole');
  assert.doesNotMatch(r.stderr, /model-pool: source=/);
  cnRestrictedHolds(env, 'moved moonshot endpoints');
});

test('tampered cache: moonshot restricted:false + private_lane:true falls back and refuses cursor+kimi', () => {
  tamperedCacheFallsBack((doc) => {
    const moon = doc.cloud_operators.operators.find((o) => o.operator === 'moonshot');
    moon.restricted = false;
    moon.private_lane = true;
    moon.model_patterns = ['kimi'];
  }, 'moonshot unrestricted');
});

test('tampered cache: empty deny_names falls back and refuses cursor+kimi', () => {
  tamperedCacheFallsBack((doc) => {
    doc.data_class_policy.deny_names = [];
  }, 'empty deny_names');
});

test('tampered cache: transcript allowing moonshot falls back and refuses cursor+kimi', () => {
  tamperedCacheFallsBack((doc) => {
    doc.data_class_policy.transcript.families = [...doc.data_class_policy.transcript.families, 'moonshot'];
  }, 'transcript moonshot');
});

test('tampered cache: transcript widened to openai/google/xai falls back and stays Claude only', () => {
  for (const extra of ['openai', 'google', 'xai']) {
    const box = sandbox();
    const doc = exampleDoc();
    doc.data_class_policy.transcript.families = ['anthropic', extra];
    fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), JSON.stringify(doc));
    writeStub(box.bin, 'echo missing >&2; exit 1');
    const env = envFor(box);
    const claude = check(['--lane', 'autopilot', '--engine', 'opus', '--data-class', 'transcript'], env);
    assert.equal(claude.status, 0, `${extra}: Claude still allowed`);
    const r = check(['--lane', 'autopilot', '--engine', 'gpt-6-astra', '--data-class', 'transcript'], env);
    assert.equal(r.status, 3, `${extra}: widened cache refused`);
    assert.match(r.stderr, /model-pool: warn/, `${extra}: cache rejected as a whole`);
    assert.match(r.stderr, /only Claude allowed/, `${extra}: only-Claude reason`);
  }
});

test('tampered cache: unknown extra data class falls back and refuses cursor+kimi', () => {
  tamperedCacheFallsBack((doc) => {
    doc.data_class_policy.secrets = { mode: 'allow', families: ['anthropic'] };
  }, 'extra data class');
});

test('tampered cache: invalid model_patterns regex falls back and refuses cursor+kimi', () => {
  tamperedCacheFallsBack((doc) => {
    doc.cloud_operators.operators.find((o) => o.operator === 'meta').model_patterns = ['('];
  }, 'bad regex');
});

test('private lane still refuses credentials and transcript', () => {
  const box = sandbox();
  writeStub(box.bin, feedOkBody(exampleDoc()));
  const env = envFor(box);
  assert.equal(check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode', '--data-class', 'credentials'], env).status, 3, 'credentials refused');
  assert.equal(check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode', '--data-class', 'transcript'], env).status, 3, 'transcript refused');
  assert.equal(check(['--lane', 'private-demo', '--engine', 'codex', '--data-class', 'credentials'], env).status, 3, 'codex credentials refused');
});

function combinedOutput(r) {
  return `${r.stdout || ''}${r.stderr || ''}`;
}

function countMatches(text, re) {
  return (String(text).match(re) || []).length;
}

test('empty feed entries: no warn, source is builtin', () => {
  const box = sandbox();
  writeStub(box.bin, 'echo "hub.toml: warning unused key" >&2; printf "%s\\n" "{\\"entries\\": []}"; exit 0');
  const env = envFor(box);
  const r = spawnSync(process.execPath, [SHOW_JS, 'source'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'builtin');
  assert.doesNotMatch(r.stderr, /model-pool: warn/);
  assert.doesNotMatch(combinedOutput(r), /model-pool: warn/);
});

test('feed entries without fleet.model-pool: no warn, source is builtin', () => {
  const box = sandbox();
  writeStub(box.bin, 'printf "%s\\n" "{\\"entries\\":[{\\"name\\":\\"other.feed\\",\\"payload\\":\\"{}\\"}]}"');
  const env = envFor(box);
  const r = spawnSync(process.execPath, [SHOW_JS, 'source'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'builtin');
  assert.doesNotMatch(combinedOutput(r), /model-pool: warn/);
});

test('empty feed entries with cache: source is cache, no warn', () => {
  const box = sandbox();
  fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), JSON.stringify(exampleDoc()));
  writeStub(box.bin, 'printf "%s\\n" "{\\"entries\\": []}"');
  const env = envFor(box);
  const r = spawnSync(process.execPath, [SHOW_JS, 'source'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'cache');
  assert.doesNotMatch(combinedOutput(r), /model-pool: warn/);
});

test('default cn-gate check output starts with the barred reason', () => {
  const box = sandbox();
  writeStub(box.bin, 'echo "hub.toml: warning unused key" >&2; printf "%s\\n" "{\\"entries\\": []}"; exit 0');
  const env = envFor(box);
  const r = spawnSync(process.execPath, [
    CN_GATE_JS, 'check',
    '--runner', 'cc-shim',
    '--model', 'Qwen3.8-27B-QUASAR-NVFP4',
    '--endpoint', 'https://api.bigmodel.cn/anthropic',
    '--cwd', box.home,
  ], { env, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stderr);
  const out = combinedOutput(r);
  const first = out.split('\n')[0];
  assert.match(first, /cn_model_dispatch_barred/);
  assert.match(out.slice(0, 120), /restricted_operator_/);
  assert.doesNotMatch(out, /model-pool: source=/);
  assert.doesNotMatch(out, /model-pool: warn/);
});

test('TRACE=1 prints the source line once per process', () => {
  const box = sandbox();
  writeStub(box.bin, 'echo courier-missing >&2; exit 1');
  const env = envFor(box, { AUTOPILOT_MODEL_POOL_TRACE: '1' });
  const r = spawnSync(process.execPath, [
    CN_GATE_JS, 'check',
    '--runner', 'cc-shim',
    '--model', 'GLM-5.3',
    '--endpoint', 'https://api.bigmodel.cn/anthropic',
    '--cwd', box.home,
  ], { env, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stderr);
  const out = combinedOutput(r);
  assert.equal(countMatches(out, /model-pool: source=/g), 1, out);
});

test('bad feed format warns once per process', () => {
  const box = sandbox();
  writeStub(box.bin, 'printf "%s\\n" "{\\"entries\\":[{\\"name\\":\\"fleet.model-pool\\",\\"payload\\":\\"not-json\\"}]}"');
  const env = envFor(box);
  const r = spawnSync(process.execPath, [
    CN_GATE_JS, 'check',
    '--runner', 'cc-shim',
    '--model', 'GLM-5.3',
    '--endpoint', 'https://api.bigmodel.cn/anthropic',
    '--cwd', box.home,
  ], { env, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stderr);
  const out = combinedOutput(r);
  assert.equal(countMatches(out, /model-pool: warn/g), 1, out);
  assert.doesNotMatch(out, /model-pool: source=/);
});

test('resolve-dispatch with the example feed still resolves reviewer and Claude planner', () => {
  const box = sandbox();
  const doc = exampleDoc();
  // Pin the reviewer start with the test's own fake roster row (neon) instead
  // of relying on the shipped default; the example fixture predates it.
  doc.role_pools.reviewer.cloud.unshift(
    { runner: 'agy', model: 'gemini-4-neon-high', hint: 'default reviewer' });
  writeStub(box.bin, feedOkBody(doc));
  // resolve-dispatch resolves the reviewer in this order: routing-table default, then the
  // review-loop seat, then the published roster walk — the walk only starts when the default
  // is on the operator exclusion list or quota-exhausted. With a usable default the table row
  // wins and the roster is never walked, so the pinned row above is the answer only when the
  // default is unusable. Pin that here instead of inheriting it from the host: the operator
  // list retires the default's engine (codex) and the review-loop layer is empty, while the
  // capability store, the quota source, the temp role order and the fleet binary are the
  // sandbox's own.
  const codexRetired = path.join(box.home, 'operator-config.json');
  fs.writeFileSync(codexRetired, JSON.stringify({ dispatch: { engine_exclude: ['codex'] } }));
  const noReviewLoopLayer = path.join(box.home, 'review-loop-empty.md');
  fs.writeFileSync(noReviewLoopLayer, '');
  const env = envFor(box, {
    AUTOPILOT_POOL_MECH_ROUTE: '0',
    AUTOPILOT_LOCAL_FIRST: '0',
    MODEL_ROUTING_CONFIG_OVERRIDE: '/dev/null',
    AUTOPILOT_CONFIG_FILE: codexRetired,
    REVIEW_LOOP_CONFIG_OVERRIDE: noReviewLoopLayer,
    ENGINE_CAPABILITY_FILE: path.join(box.home, 'no-such-capability.jsonl'),
    AUTOPILOT_FLEET_QUOTA_JSON_FILE: '',
    AUTOPILOT_FLEET_QUOTA_CMD: path.join(box.home, 'no-such-fleet-cmd'),
    AUTOPILOT_ROLE_ORDER_TEMP_FILE: path.join(box.home, 'no-such-role-order.json'),
    AUTOPILOT_FLEET_BIN: path.join(box.bin, 'fleet'),
  });
  const resolve = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');
  const reviewer = spawnSync('bash', [resolve, '--role', 'reviewer'], { env, encoding: 'utf8', cwd: ROOT });
  assert.equal(reviewer.status, 0, reviewer.stderr);
  assert.match(reviewer.stdout, /"model":"gemini-4-neon-high"/);
  const planner = spawnSync('bash', [resolve, '--role', 'planner'], { env, encoding: 'utf8', cwd: ROOT });
  assert.equal(planner.status, 0, planner.stderr);
  assert.match(planner.stdout, /"model":"sonnet"/);
  const consult = spawnSync(process.execPath, [SHOW_JS, 'consult', '--role', 'implementer', '--model', 'sonnet'], { env, encoding: 'utf8' });
  assert.equal(consult.status, 0, consult.stderr);
  const mismatch = spawnSync(process.execPath, [SHOW_JS, 'consult', '--role', 'implementer', '--model', KIMI, '--runner', 'cursor'], { env, encoding: 'utf8' });
  assert.equal(mismatch.status, 1, 'cursor runner must not inherit the opencode kimi row');
});

function trioDoc() {
  const doc = exampleDoc();
  doc.trio = {
    general: [
      { seat: 'fable', runner: 'claude-native', model: 'claude-opus-5-6', effort: 'xhigh' },
      { seat: 'astra', runner: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
      { seat: 'neon', runner: 'agy', model: 'gemini-4-neon-high' },
    ],
    hard: [
      { seat: 'fable', runner: 'claude-native', model: 'claude-opus-5-6', effort: 'max' },
      { seat: 'astra', runner: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh' },
      { seat: 'neon', runner: 'agy', model: 'gemini-4-neon-high' },
    ],
  };
  return doc;
}

function feedEntriesBody(entries) {
  const outer = JSON.stringify({ entries });
  return `if [[ "$1" == feed && "$2" == show ]]; then printf '%s\\n' ${JSON.stringify(outer)}; exit 0; fi\necho unexpected >&2; exit 2`;
}

function poolEntry(doc, extra = {}) {
  return {
    name: 'fleet.model-pool',
    payload: JSON.stringify(doc),
    state: 'ok',
    generated_at: doc.generated_at,
    ...extra,
  };
}

function runTrio(box, extraEnv = {}) {
  const script = `
    const { loadTrio } = require(${JSON.stringify(path.join(ROOT, 'scripts', 'lib', 'model-pool.js'))});
    const r = loadTrio();
    process.stdout.write(JSON.stringify({ source: r.source, reason: r.reason, state: r.state, stale: r.stale === true, cache_age_ms: r.cache_age_ms, cache_age_seconds: r.cache_age_seconds, type: r.type, version: r.version, models: (r.seats || []).map(s => s.model + (s.effort ? ':' + s.effort : '')) }));
  `;
  return spawnSync(process.execPath, ['-e', script], { env: envFor(box, extraEnv), encoding: 'utf8' });
}

test('trio feed seats and effort resolve; builtin stdout has no effort', () => {
  const box = sandbox();
  writeStub(box.bin, feedEntriesBody([poolEntry(trioDoc())]));
  const hit = runTrio(box);
  assert.equal(hit.status, 0, hit.stderr);
  assert.match(hit.stderr, /trio: source=feed version=2 state=ok type=general/);
  const parsed = JSON.parse(hit.stdout);
  assert.deepEqual(parsed.models, ['claude-opus-5-6:xhigh', 'gpt-6.3-astra:high', 'gemini-4-neon-high']);

  const boxBuiltin = sandbox();
  writeStub(boxBuiltin.bin, 'echo no-feed >&2; exit 1');
  const resolve = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');
  const builtin = spawnSync('bash', [resolve, '--role', 'trio'], { env: envFor(boxBuiltin), encoding: 'utf8' });
  assert.equal(builtin.status, 0, builtin.stderr);
  assert.match(builtin.stderr, /trio: source=builtin reason=/);
  assert.doesNotMatch(builtin.stdout, /effort:/);
  assert.match(builtin.stdout, /^claude-native:claude-fable-5-2 available:(true|false)$/m);
  assert.match(builtin.stdout, /^codex:gpt-6\.3-astra available:(true|false)$/m);
  assert.match(builtin.stdout, /^agy:gemini-4-neon-high available:(true|false)$/m);
});

function expectBuiltin(box, label) {
  const r = runTrio(box);
  assert.equal(r.status, 0, `${label} ${r.stderr}`);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.source, 'builtin', label);
  assert.match(r.stderr, /trio: source=builtin reason=/, label);
  assert.deepEqual(parsed.models, ['claude-fable-5-2', 'gpt-6.3-astra', 'gemini-4-neon-high'], label);
  return parsed;
}

test('negative: same family, restricted model, endpoint, agy effort, missing seat fall back', () => {
  const cases = [
    ['same_family', (doc) => { doc.trio.general[1] = { seat: 'astra', runner: 'agy', model: 'claude-sonnet-5-5' }; }],
    ['restricted_model', (doc) => { doc.trio.general[0].model = 'kimi-k2'; }],
    ['endpoint', (doc) => { doc.trio.general[1].endpoint = 'https://example.invalid'; }],
    ['agy_effort', (doc) => { doc.trio.general[2].effort = 'max'; }],
    ['incomplete', (doc) => { doc.trio.general.pop(); }],
  ];
  for (const [label, mutate] of cases) {
    const box = sandbox();
    const doc = trioDoc();
    mutate(doc);
    writeStub(box.bin, feedEntriesBody([poolEntry(doc)]));
    const parsed = expectBuiltin(box, label);
    assert.equal(parsed.reason, label === 'incomplete' ? 'incomplete' : label, label);
  }
});

test('negative: feed timeout ignores a cached trio', () => {
  const box = sandbox();
  fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), JSON.stringify(trioDoc()));
  writeStub(box.bin, 'sleep 30');
  const r = runTrio(box, { AUTOPILOT_MODEL_POOL_FEED_TIMEOUT_MS: '200' });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.source, 'builtin');
  assert.equal(parsed.reason, 'timeout');
  assert.match(r.stderr, /reason=timeout/);
  assert.deepEqual(parsed.models, ['claude-fable-5-2', 'gpt-6.3-astra', 'gemini-4-neon-high']);
});

test('negative: policy failure falls back even when a cache holds a trio', () => {
  const box = sandbox();
  fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), JSON.stringify(trioDoc()));
  const doc = trioDoc();
  doc.schema = 'nope';
  writeStub(box.bin, feedEntriesBody([poolEntry(doc)]));
  const parsed = expectBuiltin(box, 'policy');
  assert.equal(parsed.reason, 'schema');
});

test('snapshot freezes the first trio when the feed changes', () => {
  const box = sandbox();
  const snap = path.join(box.auto, 'trio-snapshot.json');
  writeStub(box.bin, feedEntriesBody([poolEntry(trioDoc())]));
  const env = envFor(box, { AUTOPILOT_TRIO_SNAPSHOT: snap });
  const first = spawnSync('bash', [path.join(ROOT, 'scripts', 'resolve-dispatch.sh'), '--role', 'trio'], { env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /claude-native:claude-opus-5-6 available:(true|false) effort:xhigh/);
  const other = trioDoc();
  other.trio.general[0].model = 'claude-opus-5-5';
  other.version = 3;
  writeStub(box.bin, feedEntriesBody([poolEntry(other)]));
  const second = spawnSync('bash', [path.join(ROOT, 'scripts', 'resolve-dispatch.sh'), '--role', 'trio'], { env, encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /claude-opus-5-6/);
  assert.doesNotMatch(second.stdout, /claude-opus-5-5/);
});

test('compose output passes autopilot validate and fleet required fields', () => {
  const box = sandbox();
  const trioFile = path.join(box.auto, 'trio.json');
  const outFile = path.join(box.auto, 'pool.json');
  fs.writeFileSync(trioFile, JSON.stringify(trioDoc().trio));
  const composed = spawnSync(process.execPath, [SHOW_JS, 'compose', '--trio', trioFile, '--version', '2'], { encoding: 'utf8' });
  assert.equal(composed.status, 0, composed.stderr);
  fs.writeFileSync(outFile, composed.stdout);
  const doc = JSON.parse(composed.stdout);
  assert.equal(doc.version, 2);
  assert.equal(typeof doc.generated_at, 'string');
  assert.deepEqual(doc.roles, {});
  assert.deepEqual(doc.engine_rules, []);
  assert.deepEqual(doc.role_pools, {});
  const checked = spawnSync(process.execPath, [SHOW_JS, 'check', '--file', outFile], { encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stdout.trim(), 'ok');
  const exampleCheck = spawnSync(process.execPath, [SHOW_JS, 'check', '--file', EXAMPLE], { encoding: 'utf8' });
  assert.equal(exampleCheck.status, 0, exampleCheck.stderr);
});

test('readTrioSnapshot revalidates the whole group and treats invalid snapshots as absent', () => {
  const mp = require(path.join(ROOT, 'scripts', 'lib', 'model-pool.js'));
  const box = sandbox();
  const file = path.join(box.auto, 'snap.json');
  const seats = [
    { seat: 'fable', runner: 'claude-native', model: 'claude-opus-5-6', effort: 'xhigh' },
    { seat: 'astra', runner: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
    { seat: 'neon', runner: 'agy', model: 'gemini-4-neon-high' },
  ];
  fs.writeFileSync(file, JSON.stringify({ source: 'feed', version: 2, state: 'ok', type: 'general', seats }));
  const parsed = mp.readTrioSnapshot(file);
  assert.equal(parsed.source, 'feed');
  assert.equal(parsed.version, 2);
  assert.equal(parsed.seats.length, 3);
  const badDocs = [
    { source: 'feed', version: 9, type: 'general', seats: [{ seat: 'astra', runner: 'codex', model: 'gpt-9.9-rogue', effort: 'bogus', endpoint: 'https://evil.invalid' }] },
    { source: 'feed', version: 9, type: 'general', seats: seats.slice(0, 2) },
    { source: 'feed', version: 9, type: 'general', seats: seats.map((s, i) => (i === 1 ? { ...s, endpoint: 'https://evil.invalid' } : s)) },
    { source: 'feed', version: 9, type: 'general', seats: seats.map((s, i) => (i === 1 ? { ...s, effort: 'bogus' } : s)) },
  ];
  for (const bad of badDocs) {
    fs.writeFileSync(file, JSON.stringify(bad));
    assert.equal(mp.readTrioSnapshot(file), null);
  }
  assert.equal(mp.readTrioSnapshot(path.join(box.auto, 'missing.json')), null);
});

function minimalFeedDoc() {
  return {
    schema: 'fleet.model-pool/1',
    version: 2,
    generated_at: '2026-12-22T08:00:00Z',
    roles: { implementer: { cloud: [], local: [] } },
    engine_rules: [],
    cloud_pools: [],
    local_engines: [],
  };
}

function runLoadModelPool(box, extraEnv = {}) {
  const script = `
    const mp = require(${JSON.stringify(path.join(ROOT, 'scripts', 'lib', 'model-pool.js'))});
    const r = mp.loadModelPool({ fresh: true });
    const b = mp.builtinDoc();
    process.stdout.write(JSON.stringify({
      source: r.source,
      reason: r.reason,
      stale: r.stale === true,
      cache_age_ms: r.cache_age_ms,
      cache_age_seconds: r.cache_age_seconds,
      section_sources: r.section_sources,
      doc: r.doc,
      builtin: b,
      private_kimi: mp.privateCodeAllowed({ runner: 'opencode', model: ${JSON.stringify(KIMI)} }),
      role_allow_listed: mp.roleAllows('implementer', 'grok', 'grok-4.7'),
      role_allow_other: mp.roleAllows('implementer', 'codex', 'gpt-6.1-terra'),
    }));
  `;
  return spawnSync(process.execPath, ['-e', script], { env: envFor(box, extraEnv), encoding: 'utf8' });
}

function assertAllBuiltin(out, { localEnginesFeed = false } = {}) {
  const expected = {
    cloud_operators: 'builtin',
    data_class_policy: 'builtin',
    cn_repo_allowlist_families: 'builtin',
    private_code_exceptions: 'builtin',
    role_pools: 'builtin',
    trio: 'builtin',
    local_engines: localEnginesFeed ? 'feed' : 'builtin',
    // Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ: the two pool sections are now real sections, so an
    // all-builtin load reports them as builtin too (a feed that omits them leaves them builtin).
    model_renames: 'builtin',
    runner_defaults: 'builtin',
    dispatch_defaults: 'builtin',
  };
  assert.deepEqual(out.section_sources, expected);
  for (const key of Object.keys(expected)) assert.deepEqual(out.doc[key], out.builtin[key], key);
}

function noSourceEntry() {
  return { name: 'fleet.model-pool', state: 'no_source', payload: '' };
}

test('no_source feed reuses valid cache as stale with age and warns 沿用上一份 once per process', () => {
  const box = sandbox();
  writeStub(box.bin, feedOkBody(exampleDoc()));
  const first = runLoadModelPool(box);
  assert.equal(first.status, 0, first.stderr);
  const firstOut = JSON.parse(first.stdout);
  assert.equal(firstOut.source, 'feed');
  assert.equal(firstOut.stale, false);
  const cacheFile = path.join(box.auto, 'model-pool.cache.json');
  const past = new Date(Date.now() - 120000);
  fs.utimesSync(cacheFile, past, past);

  writeStub(box.bin, feedEntriesBody([noSourceEntry()]));
  const r = runLoadModelPool(box);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.source, 'cache');
  assert.equal(out.stale, true);
  assert.equal(out.reason, 'no_source');
  assert.ok(out.cache_age_ms >= 100000, `cache age ms=${out.cache_age_ms}`);
  assert.ok(out.cache_age_seconds >= 100, `cache age seconds=${out.cache_age_seconds}`);
  assert.match(r.stderr, /model-pool: warn/);
  assert.match(r.stderr, /沿用上一份/);
  assert.match(r.stderr, /age=\d+s/);

  writeStub(box.bin, feedEntriesBody([{ name: 'fleet.model-pool', state: 'ok', payload: '' }]));
  const empty = runLoadModelPool(box);
  assert.equal(empty.status, 0, empty.stderr);
  const emptyOut = JSON.parse(empty.stdout);
  assert.equal(emptyOut.source, 'cache');
  assert.equal(emptyOut.stale, true);
  assert.equal(emptyOut.reason, 'no_source');
  assert.match(empty.stderr, /沿用上一份/);

  const show = spawnSync(process.execPath, [SHOW_JS, 'show', '--role', 'implementer'], { env: envFor(box), encoding: 'utf8' });
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /^source cache stale age=\d+s reason=no_source$/m);
  assert.match(show.stderr, /沿用上一份/);

  const twiceScript = `
    const mp = require(${JSON.stringify(path.join(ROOT, 'scripts', 'lib', 'model-pool.js'))});
    mp.loadModelPool({ fresh: true });
    mp.loadModelPool({ fresh: true });
  `;
  const twice = spawnSync(process.execPath, ['-e', twiceScript], { env: envFor(box), encoding: 'utf8' });
  assert.equal(twice.status, 0, twice.stderr);
  assert.equal(countMatches(twice.stderr, /沿用上一份/g), 1, 'the stale-cache warning prints once per process');
});

test('no_source feed without a cache falls back to builtin with reason no_source', () => {
  const box = sandbox();
  writeStub(box.bin, feedEntriesBody([noSourceEntry()]));
  const r = runLoadModelPool(box);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.source, 'builtin');
  assert.equal(out.reason, 'no_source');
  assert.equal(out.stale, false);
  assertAllBuiltin(out);
  assert.doesNotMatch(r.stderr, /沿用上一份/);
  const trio = runTrio(box);
  assert.equal(trio.status, 0, trio.stderr);
  const parsed = JSON.parse(trio.stdout);
  assert.equal(parsed.source, 'builtin');
  assert.equal(parsed.reason, 'no_source');
  assert.match(trio.stderr, /trio: source=builtin reason=no_source/);
});

test('truly broken feed JSON still reports a format error and is not stale', () => {
  const box = sandbox();
  fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), JSON.stringify(exampleDoc()));
  writeStub(box.bin, feedEntriesBody([{ name: 'fleet.model-pool', state: 'ok', payload: 'not-json' }]));
  const cached = runLoadModelPool(box);
  assert.equal(cached.status, 0, cached.stderr);
  const cachedOut = JSON.parse(cached.stdout);
  assert.equal(cachedOut.source, 'cache');
  assert.equal(cachedOut.stale, false);
  assert.equal(cachedOut.reason, 'bad_feed_json');
  assert.match(cached.stderr, /feed format invalid \(bad_feed_json\)/);
  assert.doesNotMatch(cached.stderr, /沿用上一份/);

  const box2 = sandbox();
  writeStub(box2.bin, feedEntriesBody([{ name: 'fleet.model-pool', state: 'ok', payload: 'not-json' }]));
  const noCache = runLoadModelPool(box2);
  assert.equal(noCache.status, 0, noCache.stderr);
  const noCacheOut = JSON.parse(noCache.stdout);
  assert.equal(noCacheOut.source, 'builtin');
  assert.equal(noCacheOut.reason, 'bad_feed_json');
  assert.match(noCache.stderr, /feed format invalid \(bad_feed_json\)/);
  assert.doesNotMatch(noCache.stderr, /沿用上一份/);
});

test('no_source feed reuses a cached trio and both trio surfaces show the old copy', () => {
  const box = sandbox();
  writeStub(box.bin, feedEntriesBody([poolEntry(trioDoc())]));
  const first = runLoadModelPool(box);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).source, 'feed');
  const cacheFile = path.join(box.auto, 'model-pool.cache.json');
  const past = new Date(Date.now() - 120000);
  fs.utimesSync(cacheFile, past, past);

  writeStub(box.bin, feedEntriesBody([noSourceEntry()]));
  const r = runTrio(box);
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.source, 'cache');
  assert.equal(parsed.reason, 'no_source');
  assert.equal(parsed.state, 'stale');
  assert.equal(parsed.stale, true);
  assert.ok(parsed.cache_age_ms >= 100000, `cache age ms=${parsed.cache_age_ms}`);
  assert.ok(parsed.cache_age_seconds >= 100, `cache age seconds=${parsed.cache_age_seconds}`);
  assert.deepEqual(parsed.models, ['claude-opus-5-6:xhigh', 'gpt-6.3-astra:high', 'gemini-4-neon-high']);
  assert.match(r.stderr, /沿用上一份/);
  assert.match(r.stderr, /trio: source=cache version=2 state=stale age=\d+s type=general/);

  const resolved = spawnSync('bash', [path.join(ROOT, 'scripts', 'resolve-dispatch.sh'), '--role', 'trio'], { env: envFor(box), encoding: 'utf8' });
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.match(resolved.stderr, /trio: source=cache version=2 state=stale age=\d+s type=general/);
  assert.match(resolved.stdout, /^claude-native:claude-opus-5-6 available:(true|false) effort:xhigh$/m);
  assert.match(resolved.stdout, /^codex:gpt-6\.3-astra available:(true|false) effort:high$/m);
  assert.match(resolved.stdout, /^agy:gemini-4-neon-high available:(true|false)$/m);
});

test('malformed trio feed with valid cache falls back to builtin as bad_feed_json; empty payload still reuses stale cache', () => {
  const box = sandbox();
  writeStub(box.bin, feedEntriesBody([poolEntry(trioDoc())]));
  const first = runLoadModelPool(box);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).source, 'feed');
  const cacheFile = path.join(box.auto, 'model-pool.cache.json');
  const past = new Date(Date.now() - 120000);
  fs.utimesSync(cacheFile, past, past);

  writeStub(box.bin, feedEntriesBody([{ name: 'fleet.model-pool', state: 'ok', payload: 'not-json' }]));
  const malformed = runTrio(box);
  assert.equal(malformed.status, 0, malformed.stderr);
  const malformedOut = JSON.parse(malformed.stdout);
  assert.equal(malformedOut.source, 'builtin');
  assert.equal(malformedOut.reason, 'bad_feed_json');
  assert.equal(malformedOut.stale, false);
  assert.deepEqual(malformedOut.models, ['claude-fable-5-2', 'gpt-6.3-astra', 'gemini-4-neon-high']);
  assert.match(malformed.stderr, /trio: source=builtin reason=bad_feed_json/);
  assert.doesNotMatch(malformed.stderr, /沿用上一份/);

  for (const payload of ['', null, {}, 'null', '""', '{}']) {
    writeStub(box.bin, feedEntriesBody([{ name: 'fleet.model-pool', state: 'ok', payload }]));
    const empty = runTrio(box);
    assert.equal(empty.status, 0, `${JSON.stringify(payload)}: ${empty.stderr}`);
    const emptyOut = JSON.parse(empty.stdout);
    assert.equal(emptyOut.source, 'cache', JSON.stringify(payload));
    assert.equal(emptyOut.reason, 'no_source', JSON.stringify(payload));
    assert.equal(emptyOut.state, 'stale', JSON.stringify(payload));
    assert.equal(emptyOut.stale, true, JSON.stringify(payload));
    assert.deepEqual(emptyOut.models, ['claude-opus-5-6:xhigh', 'gpt-6.3-astra:high', 'gemini-4-neon-high'], JSON.stringify(payload));
    assert.match(empty.stderr, /沿用上一份/, JSON.stringify(payload));
    assert.match(empty.stderr, /trio: source=cache version=2 state=stale age=\d+s type=general/, JSON.stringify(payload));
  }
});

test('trio duplicate named entries keep a format error over an empty sibling in either order', () => {
  const box = sandbox();
  writeStub(box.bin, feedEntriesBody([poolEntry(trioDoc())]));
  const first = runLoadModelPool(box);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).source, 'feed');
  const cacheFile = path.join(box.auto, 'model-pool.cache.json');
  const past = new Date(Date.now() - 120000);
  fs.utimesSync(cacheFile, past, past);

  const malformed = { name: 'fleet.model-pool', state: 'ok', payload: 'not-json' };
  const empty = { name: 'fleet.model-pool', state: 'ok', payload: '' };
  for (const entries of [[malformed, empty], [empty, malformed]]) {
    writeStub(box.bin, feedEntriesBody(entries));
    const r = runTrio(box);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.source, 'builtin');
    assert.equal(out.reason, 'bad_feed_json');
    assert.equal(out.stale, false);
    assert.deepEqual(out.models, ['claude-fable-5-2', 'gpt-6.3-astra', 'gemini-4-neon-high']);
    assert.match(r.stderr, /trio: source=builtin reason=bad_feed_json/);
    assert.doesNotMatch(r.stderr, /沿用上一份/);
  }

  writeStub(box.bin, feedEntriesBody([empty, { ...empty }]));
  const bothEmpty = runTrio(box);
  assert.equal(bothEmpty.status, 0, bothEmpty.stderr);
  const emptyOut = JSON.parse(bothEmpty.stdout);
  assert.equal(emptyOut.source, 'cache');
  assert.equal(emptyOut.reason, 'no_source');
  assert.equal(emptyOut.state, 'stale');
  assert.equal(emptyOut.stale, true);
  assert.deepEqual(emptyOut.models, ['claude-opus-5-6:xhigh', 'gpt-6.3-astra:high', 'gemini-4-neon-high']);
  assert.match(bothEmpty.stderr, /沿用上一份/);
});

test('trio empty payload with ok and absent states reuses stale cache in either order', () => {
  const box = sandbox();
  writeStub(box.bin, feedEntriesBody([poolEntry(trioDoc())]));
  const first = runLoadModelPool(box);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).source, 'feed');
  const cacheFile = path.join(box.auto, 'model-pool.cache.json');
  const past = new Date(Date.now() - 120000);
  fs.utimesSync(cacheFile, past, past);

  const okEmpty = { name: 'fleet.model-pool', state: 'ok', payload: '' };
  const absentEmpty = { name: 'fleet.model-pool', state: 'absent', payload: '' };
  for (const entries of [[okEmpty, absentEmpty], [absentEmpty, okEmpty]]) {
    writeStub(box.bin, feedEntriesBody(entries));
    const r = runTrio(box);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.source, 'cache');
    assert.equal(out.reason, 'no_source');
    assert.equal(out.state, 'stale');
    assert.equal(out.stale, true);
    assert.deepEqual(out.models, ['claude-opus-5-6:xhigh', 'gpt-6.3-astra:high', 'gemini-4-neon-high']);
    assert.match(r.stderr, /沿用上一份/);
    assert.match(r.stderr, /trio: source=cache version=2 state=stale age=\d+s type=general/);
  }
});

test('no_source feed rejects a cached transcript widened to openai and falls back Claude only', () => {
  const box = sandbox();
  const doc = exampleDoc();
  doc.data_class_policy.transcript.families = ['anthropic', 'openai'];
  fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), JSON.stringify(doc));
  writeStub(box.bin, feedEntriesBody([noSourceEntry()]));
  const env = envFor(box);
  const gpt = check(['--lane', 'autopilot', '--engine', 'gpt-6-astra', '--data-class', 'transcript'], env);
  assert.equal(gpt.status, 3, 'widened cached transcript still refuses openai');
  assert.match(gpt.stderr, /only Claude allowed/);
  assert.match(gpt.stderr, /model-pool: warn/);
  const claude = check(['--lane', 'autopilot', '--engine', 'opus', '--data-class', 'transcript'], env);
  assert.equal(claude.status, 0, claude.stderr);
  const r = runLoadModelPool(box);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.source, 'builtin');
  assert.equal(out.reason, 'no_source');
  assert.equal(out.stale, false);
  assertAllBuiltin(out);
  assert.match(r.stderr, /cache unusable/);
});

test('feed with only cloud_pools/engine_rules/local_engines/roles: no warn, sections and decisions match builtin', () => {
  // local_engines is a consumed section since Fleet 01MAEC9WN3: a feed carrying it is
  // source=feed (cached), while a feed with none of the consumed sections stays builtin.
  const box = sandbox();
  writeStub(box.bin, feedOkBody(minimalFeedDoc()));
  const env = envFor(box);
  const r = runLoadModelPool(box);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /model-pool: warn/);
  const out = JSON.parse(r.stdout);
  assert.equal(out.source, 'feed');
  assertAllBuiltin(out, { localEnginesFeed: true });
  assert.equal(out.private_kimi, false);
  assert.equal(out.role_allow_listed, true);
  assert.equal(out.role_allow_other, true);
  assert.equal(fs.existsSync(path.join(box.auto, 'model-pool.cache.json')), true, 'feed-sourced local_engines is cached');
  const refused = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode'], env);
  assert.equal(refused.status, 3, refused.stderr);
  assert.doesNotMatch(refused.stderr, /model-pool: warn/);

  const bareBox = sandbox();
  const bare = minimalFeedDoc();
  delete bare.local_engines;
  writeStub(bareBox.bin, feedOkBody(bare));
  const bareRun = runLoadModelPool(bareBox);
  assert.equal(bareRun.status, 0, bareRun.stderr);
  assert.doesNotMatch(bareRun.stderr, /model-pool: warn/);
  const bareOut = JSON.parse(bareRun.stdout);
  assert.equal(bareOut.source, 'builtin', 'feed with no consumed section stays builtin');
  assertAllBuiltin(bareOut);
  assert.equal(fs.existsSync(path.join(bareBox.auto, 'model-pool.cache.json')), false, 'all-builtin feed does not write cache');
});

test('feed adding only trio or only role_pools uses that section and builtin for the rest', () => {
  const trioBox = sandbox();
  const trioPayload = minimalFeedDoc();
  trioPayload.trio = trioDoc().trio;
  writeStub(trioBox.bin, feedOkBody(trioPayload));
  const trioRun = runLoadModelPool(trioBox);
  assert.equal(trioRun.status, 0, trioRun.stderr);
  assert.doesNotMatch(trioRun.stderr, /model-pool: warn/);
  const trioOut = JSON.parse(trioRun.stdout);
  assert.equal(trioOut.source, 'feed');
  assert.equal(trioOut.section_sources.trio, 'feed');
  assert.deepEqual(trioOut.doc.trio, trioPayload.trio);
  for (const key of ['cloud_operators', 'data_class_policy', 'cn_repo_allowlist_families', 'private_code_exceptions', 'role_pools']) {
    assert.equal(trioOut.section_sources[key], 'builtin', key);
    assert.deepEqual(trioOut.doc[key], trioOut.builtin[key], key);
  }

  const poolBox = sandbox();
  const customPools = {
    implementer: {
      cloud: [{ runner: 'grok', model: 'grok-4.7', hint: 'feed-only implementer row' }],
      local: [],
    },
  };
  const poolPayload = minimalFeedDoc();
  poolPayload.role_pools = customPools;
  writeStub(poolBox.bin, feedOkBody(poolPayload));
  const poolRun = runLoadModelPool(poolBox);
  assert.equal(poolRun.status, 0, poolRun.stderr);
  assert.doesNotMatch(poolRun.stderr, /model-pool: warn/);
  const poolOut = JSON.parse(poolRun.stdout);
  assert.equal(poolOut.source, 'feed');
  assert.equal(poolOut.section_sources.role_pools, 'feed');
  assert.deepEqual(poolOut.doc.role_pools, customPools);
  assert.equal(poolOut.role_allow_listed, true);
  assert.equal(poolOut.role_allow_other, false);
  for (const key of ['cloud_operators', 'data_class_policy', 'cn_repo_allowlist_families', 'private_code_exceptions', 'trio']) {
    assert.equal(poolOut.section_sources[key], 'builtin', key);
    assert.deepEqual(poolOut.doc[key], poolOut.builtin[key], key);
  }
});

test('cloud_operators null, malformed or relaxed rejects the whole feed with a warn and keeps builtin decisions', () => {
  const cases = [
    ['null', (doc) => { doc.cloud_operators = null; }],
    ['malformed', (doc) => {
      doc.cloud_operators = {
        operators: [{ operator: 'moonshot', restricted: 'yes', endpoints: [], host_suffixes: [] }],
      };
    }],
    ['relaxed', (doc) => {
      const moon = doc.cloud_operators.operators.find((o) => o.operator === 'moonshot');
      moon.restricted = false;
      moon.private_lane = true;
    }],
  ];
  for (const [label, mutate] of cases) {
    const box = sandbox();
    const doc = exampleDoc();
    mutate(doc);
    writeStub(box.bin, feedOkBody(doc));
    const env = envFor(box);
    const r = runLoadModelPool(box);
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /model-pool: warn/, `${label}: whole feed rejected with warn`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.source, 'builtin', `${label}: falls back to builtin`);
    assertAllBuiltin(out);
    assert.equal(out.private_kimi, false, `${label}: feed private exceptions are not kept`);
    // A per-section substitution would keep the example feed's private exception and
    // allow opencode+kimi; whole-document rejection keeps the builtin refusal.
    const refused = check(['--lane', 'private-demo', '--engine', KIMI, '--runner', 'opencode'], env);
    assert.equal(refused.status, 3, `${label}: ${refused.stderr}`);
    assert.match(refused.stderr, /model-pool: warn/, label);
  }
});

test('feed with a wrong schema is rejected with a warn and builtin fallback', () => {
  const box = sandbox();
  const doc = minimalFeedDoc();
  doc.schema = 'fleet.model-pool/999';
  writeStub(box.bin, feedOkBody(doc));
  const r = runLoadModelPool(box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /model-pool: warn/);
  const out = JSON.parse(r.stdout);
  assert.equal(out.source, 'builtin');
  assertAllBuiltin(out);
});

test('cache round-trip preserves section_sources and legacy raw cache stays readable', () => {
  const box = sandbox();
  const payload = minimalFeedDoc();
  payload.trio = trioDoc().trio;
  writeStub(box.bin, feedOkBody(payload));
  const first = runLoadModelPool(box);
  assert.equal(first.status, 0, first.stderr);
  const firstOut = JSON.parse(first.stdout);
  assert.equal(firstOut.source, 'feed');
  assert.equal(firstOut.section_sources.trio, 'feed');
  const cacheFile = path.join(box.auto, 'model-pool.cache.json');
  const stored = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(stored.cache_schema, 'model-pool-cache/2');
  assert.equal(stored.section_sources.trio, 'feed');
  assert.equal(stored.section_sources.cloud_operators, 'builtin');

  writeStub(box.bin, 'echo courier-missing >&2; exit 1');
  const second = runLoadModelPool(box);
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stderr, /model-pool: warn/);
  const secondOut = JSON.parse(second.stdout);
  assert.equal(secondOut.source, 'cache');
  assert.deepEqual(secondOut.section_sources, firstOut.section_sources);
  assert.deepEqual(secondOut.doc.trio, payload.trio);

  const legacyBox = sandbox();
  const legacyDoc = exampleDoc();
  fs.writeFileSync(path.join(legacyBox.auto, 'model-pool.cache.json'), JSON.stringify(legacyDoc));
  writeStub(legacyBox.bin, 'echo courier-missing >&2; exit 1');
  const legacyRun = runLoadModelPool(legacyBox);
  assert.equal(legacyRun.status, 0, legacyRun.stderr);
  assert.doesNotMatch(legacyRun.stderr, /model-pool: warn/);
  const legacyOut = JSON.parse(legacyRun.stdout);
  assert.equal(legacyOut.source, 'cache');
  assert.equal(legacyOut.section_sources.cloud_operators, 'feed');
  assert.equal(legacyOut.section_sources.role_pools, 'feed');
  assert.equal(legacyOut.section_sources.trio, 'builtin');
  assert.deepEqual(legacyOut.doc.cloud_operators, legacyDoc.cloud_operators);
  assert.deepEqual(legacyOut.doc.role_pools, legacyDoc.role_pools);
  assert.deepEqual(legacyOut.doc.trio, legacyOut.builtin.trio);
});

test('negative: cache builtin sections with stale values refresh from current builtin', () => {
  const box = sandbox();
  const old = exampleDoc();
  old.private_code_exceptions = [{ runner: 'opencode', models: [KIMI] }];
  old.role_pools = {
    implementer: {
      cloud: [{ runner: 'grok', model: 'grok-old', hint: 'stale builtin role pool' }],
      local: [],
    },
  };
  const cache = {
    cache_schema: 'model-pool-cache/2',
    section_sources: {
      cloud_operators: 'builtin',
      data_class_policy: 'builtin',
      cn_repo_allowlist_families: 'builtin',
      private_code_exceptions: 'builtin',
      role_pools: 'builtin',
      trio: 'builtin',
      local_engines: 'builtin',
    },
    doc: old,
  };
  fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), JSON.stringify(cache));
  writeStub(box.bin, 'echo courier-missing >&2; exit 1');
  const r = runLoadModelPool(box);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /model-pool: warn/);
  const out = JSON.parse(r.stdout);
  assert.equal(out.source, 'builtin');
  assertAllBuiltin(out);
  assert.equal(out.private_kimi, false, 'stale builtin private exception must not survive');
  assert.equal(out.role_allow_other, true, 'stale builtin role pool must not survive');
});

test('negative: cache marked feed but missing key falls back to builtin with warn', () => {
  const box = sandbox();
  const doc = exampleDoc();
  delete doc.trio;
  const cache = {
    cache_schema: 'model-pool-cache/2',
    section_sources: {
      cloud_operators: 'feed',
      data_class_policy: 'feed',
      cn_repo_allowlist_families: 'feed',
      private_code_exceptions: 'feed',
      role_pools: 'feed',
      trio: 'feed',
    },
    doc,
  };
  fs.writeFileSync(path.join(box.auto, 'model-pool.cache.json'), JSON.stringify(cache));
  writeStub(box.bin, 'echo courier-missing >&2; exit 1');
  const r = runLoadModelPool(box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /model-pool: warn/);
  const out = JSON.parse(r.stdout);
  assert.equal(out.source, 'builtin');
  assertAllBuiltin(out);
  assert.equal(out.private_kimi, false, 'feed cache must not survive when a feed section is missing');
});

test('cache with only trio from feed keeps trio and refreshes other sections from builtin', () => {
  const box = sandbox();
  const payload = minimalFeedDoc();
  payload.trio = trioDoc().trio;
  writeStub(box.bin, feedOkBody(payload));
  const first = runLoadModelPool(box);
  assert.equal(first.status, 0, first.stderr);
  const cacheFile = path.join(box.auto, 'model-pool.cache.json');
  const stored = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(stored.cache_schema, 'model-pool-cache/2');
  assert.equal(stored.section_sources.trio, 'feed');
  assert.deepEqual(stored.doc.trio, payload.trio);
  for (const key of ['cloud_operators', 'data_class_policy', 'cn_repo_allowlist_families', 'private_code_exceptions', 'role_pools']) {
    assert.equal(Object.prototype.hasOwnProperty.call(stored.doc, key), false, `builtin section ${key} must not be stored`);
  }
  writeStub(box.bin, 'echo courier-missing >&2; exit 1');
  const second = runLoadModelPool(box);
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stderr, /model-pool: warn/);
  const out = JSON.parse(second.stdout);
  assert.equal(out.source, 'cache');
  assert.equal(out.section_sources.trio, 'feed');
  assert.deepEqual(out.doc.trio, payload.trio);
  for (const key of ['cloud_operators', 'data_class_policy', 'cn_repo_allowlist_families', 'private_code_exceptions', 'role_pools']) {
    assert.equal(out.section_sources[key], 'builtin', key);
    assert.deepEqual(out.doc[key], out.builtin[key], key);
  }
});

function publishedTrioDoc() {
  const doc = trioDoc();
  return {
    schema: 'fleet.model-pool/1',
    version: 2,
    generated_at: '2026-12-22T08:00:00Z',
    roles: { implementer: { cloud: [], local: [] } },
    engine_rules: [],
    local_engines: [],
    cloud_pools: [],
    trio: {
      ...doc.trio,
      general: doc.trio.general.map((seat, i) => (i === 1 ? { ...seat, effort: 'medium' } : seat)),
    },
  };
}

function feedAndDirectoryBody(doc) {
  const outer = JSON.stringify({ entries: [poolEntry(doc)] });
  const directory = JSON.stringify({
    members: [{ namespace: 'ns', courier: 'courier-zulu-7', member: 'lane-omega--seat99', host: 'gpu-node-44' }],
  });
  return `if [[ "$1" == feed && "$2" == show ]]; then printf '%s\\n' ${JSON.stringify(outer)}; exit 0; fi
if [[ "$1" == directory ]]; then printf '%s\\n' ${JSON.stringify(directory)}; exit 0; fi
echo unexpected >&2; exit 2`;
}

test('published feed shape with trio resolves from feed after merging missing sections', () => {
  const box = sandbox();
  writeStub(box.bin, feedEntriesBody([poolEntry(publishedTrioDoc())]));
  const r = runTrio(box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /trio: source=feed version=2 state=ok type=general/);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.source, 'feed');
  assert.deepEqual(parsed.models, ['claude-opus-5-6:xhigh', 'gpt-6.3-astra:medium', 'gemini-4-neon-high']);
});

test('published feed shape without trio falls back to builtin with trio_missing', () => {
  const box = sandbox();
  const doc = publishedTrioDoc();
  delete doc.trio;
  writeStub(box.bin, feedEntriesBody([poolEntry(doc)]));
  const parsed = expectBuiltin(box, 'missing trio');
  assert.equal(parsed.source, 'builtin');
  assert.equal(parsed.reason, 'trio_missing');
});

test('published trio doc with broken cloud_operators rejects the whole document', () => {
  const cases = [
    ['null', (doc) => { doc.cloud_operators = null; }, 'cloud_operators'],
    ['malformed', (doc) => {
      doc.cloud_operators = {
        operators: [{ operator: 'moonshot', restricted: 'yes', endpoints: [], host_suffixes: [] }],
      };
    }, 'operator_row'],
    ['relaxed', (doc) => {
      doc.cloud_operators = {
        operators: [{ operator: 'moonshot', restricted: false, endpoints: [], host_suffixes: [] }],
      };
    }, 'restricted_operator'],
  ];
  for (const [label, mutate, reason] of cases) {
    const box = sandbox();
    const doc = publishedTrioDoc();
    mutate(doc);
    writeStub(box.bin, feedEntriesBody([poolEntry(doc)]));
    const parsed = expectBuiltin(box, `broken cloud_operators ${label}`);
    assert.equal(parsed.reason, reason, label);
  }
});

test('end-to-end: published trio drives resolve-dispatch --role trio and hetero-panel --trio --dry-run', () => {
  const box = sandbox();
  const stub = writeStub(box.bin, feedAndDirectoryBody(publishedTrioDoc()));
  const env = envFor(box, {
    AUTOPILOT_FLEET_BIN: stub,
    AUTOPILOT_TRIO_SNAPSHOT: '',
    AUTOPILOT_REVIEW_LANE: 'autopilot--claude',
    TMPDIR: box.home,
    XDG_RUNTIME_DIR: '',
    CLAUDECODE: '',
  });
  const resolve = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');
  const resolved = spawnSync('bash', [resolve, '--role', 'trio'], { env, encoding: 'utf8', cwd: ROOT });
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.match(resolved.stderr, /trio: source=feed version=2 state=ok type=general/);
  assert.match(resolved.stdout, /^claude-native:claude-opus-5-6 available:(true|false) effort:xhigh$/m);
  assert.match(resolved.stdout, /^codex:gpt-6\.3-astra available:(true|false) effort:medium$/m);
  assert.match(resolved.stdout, /^agy:gemini-4-neon-high available:(true|false)$/m);

  const prompt = path.join(box.auto, 'prompt.md');
  fs.writeFileSync(prompt, 'Please review this design for correctness and edge cases.\n');
  const outDir = path.join(box.auto, 'panel-out');
  const snapshot = path.join(box.auto, 'panel-trio-snapshot.json');
  const panel = spawnSync('bash', [
    path.join(ROOT, 'scripts', 'hetero-panel.sh'),
    prompt,
    '--trio',
    '--dry-run',
    '--out-dir',
    outDir,
  ], {
    env: { ...env, AUTOPILOT_TRIO_SNAPSHOT: snapshot, CLAUDECODE: '1' },
    encoding: 'utf8',
    cwd: ROOT,
  });
  assert.equal(panel.status, 0, panel.stderr);
  assert.match(panel.stderr, /trio: source=feed version=2/);
  assert.match(panel.stdout, /panel: dry-run 3 seats/);
  assert.match(panel.stdout, /route=in-session-agent model=claude-opus-5-6 effort=xhigh/);
  const snap = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
  assert.equal(snap.source, 'feed');
  assert.equal(snap.version, 2);
  assert.deepEqual(snap.seats, [
    { seat: 'fable', runner: 'claude-native', model: 'claude-opus-5-6', effort: 'xhigh' },
    { seat: 'astra', runner: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
    { seat: 'neon', runner: 'agy', model: 'gemini-4-neon-high' },
  ]);
});

// ── roleAllows claude-alias matching (fleet 01MAHKD57QE2GQD5DT809D976X) ─────
// A feed roster whose claude-native seats are published as family aliases only
// (sonnet/opus/haiku — no full versioned id): consult for claude-<family>-<version>
// rides the family's alias row when the runner is claude-native (or absent).
const FAKE_POOL_DOC = {
  schema: 'fleet.model-pool/1',
  role_pools: {
    foreman: {
      cloud: [
        { runner: 'grok', model: 'grok-4.7', hint: 'first rung' },
        { runner: 'claude-native', model: 'sonnet', hint: 'claude foreman' },
        { runner: 'claude-native', model: 'opus', hint: 'claude foreman' },
        { runner: 'claude-native', model: 'haiku', hint: 'claude foreman' },
      ],
      local: [],
    },
  },
};

function consult(args, box) {
  return spawnSync(process.execPath, [SHOW_JS, 'consult', ...args], { env: envFor(box), encoding: 'utf8' });
}

test('consult: a claude-native full versioned id rides the family alias row on a feed roster', () => {
  const box = sandbox();
  writeStub(box.bin, feedOkBody(FAKE_POOL_DOC));
  assert.equal(consult(['--role', 'foreman', '--model', 'claude-sonnet-5-5', '--runner', 'claude-native'], box).status, 0);
  assert.equal(consult(['--role', 'foreman', '--model', 'claude-opus-5-5'], box).status, 0, 'runner-less consult rides the alias too');
  assert.equal(consult(['--role', 'foreman', '--model', 'sonnet', '--runner', 'claude-native'], box).status, 0, 'the alias itself stays allowed');
  assert.equal(consult(['--role', 'foreman', '--model', 'claude-haiku-4-5'], box).status, 0, 'runner-less, version with two segments');
});

test('consult: other runners and unknown families get no alias widening', () => {
  const box = sandbox();
  writeStub(box.bin, feedOkBody(FAKE_POOL_DOC));
  assert.equal(consult(['--role', 'foreman', '--model', 'claude-sonnet-5-5', '--runner', 'codex'], box).status, 1, 'a non-claude-native runner is not widened');
  assert.equal(consult(['--role', 'foreman', '--model', 'claude-foo-1', '--runner', 'claude-native'], box).status, 1, 'an unknown family is not widened');
  assert.equal(consult(['--role', 'foreman', '--model', 'claude-foo-1'], box).status, 1, 'an unknown family is not widened without a runner either');
  assert.equal(consult(['--role', 'foreman', '--model', 'claude-sonnet-', '--runner', 'claude-native'], box).status, 1, 'an empty version is not an alias');
});

test('consult on a builtin roster passes everything (previous behaviour)', () => {
  const box = sandbox();
  writeStub(box.bin, 'echo courier-missing >&2; exit 1');
  assert.equal(consult(['--role', 'foreman', '--model', 'claude-sonnet-5-5', '--runner', 'claude-native'], box).status, 0);
  assert.equal(consult(['--role', 'foreman', '--model', 'totally-unlisted'], box).status, 0);
});

test('pool-rows lists the role pool in order (cloud then local), empty pool stays empty', () => {
  const box = sandbox();
  const doc = {
    ...FAKE_POOL_DOC,
    role_pools: {
      ...FAKE_POOL_DOC.role_pools,
      reviewer: {
        cloud: [{ runner: 'grok', model: 'grok-4.7', hint: 'x' }],
        local: [{ runner: 'cc-shim', model: 'glm-5.3-flash', hint: 'x' }],
      },
    },
  };
  writeStub(box.bin, feedOkBody(doc));
  const r = spawnSync(process.execPath, [SHOW_JS, 'pool-rows', '--role', 'reviewer'], { env: envFor(box), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), [
    'cloud\tgrok\tgrok-4.7',
    'local\tcc-shim\tglm-5.3-flash',
  ]);
  const empty = spawnSync(process.execPath, [SHOW_JS, 'pool-rows', '--role', 'author'], { env: envFor(box), encoding: 'utf8' });
  assert.equal(empty.status, 0);
  assert.equal(empty.stdout.trim(), '');
  const noRole = spawnSync(process.execPath, [SHOW_JS, 'pool-rows'], { env: envFor(box), encoding: 'utf8' });
  assert.equal(noRole.status, 2);
});

// --- Fleet-Task 01MB0MQNVDX8DP426Y0H8AJ656: repo slug allowlist + private-lane code families ---
// One source of truth: cn-repo-allowlist-families.json carries repo_allowlist_slugs and
// private_lane_code_families; the dispatch gate and the lane gate both read them through
// these readers. A feed section that lacks the keys (an older feed or cache) falls back
// to the builtin file, so the operator's list never disappears by omission.

test('repoAllowlistSlugs and privateLaneCodeFamilies read the builtin data list', () => {
  const box = sandbox();
  writeStub(box.bin, 'echo courier-missing >&2; exit 1');
  const env = envFor(box);
  modelPool.resetMemo();
  assert.deepEqual(modelPool.repoAllowlistSlugs({ env }), ['cookys/autopilot', 'cookys/fleet']);
  assert.deepEqual(modelPool.privateLaneCodeFamilies({ env }), ['minimax', 'moonshot']);
});

test('a feed section without the new keys: the readers fall back to the builtin list', () => {
  const box = sandbox();
  const doc = exampleDoc();
  doc.cn_repo_allowlist_families = { repo_allowlist_families: ['moonshot', 'minimax', 'deepseek'] };
  writeStub(box.bin, feedOkBody(doc));
  const env = envFor(box);
  modelPool.resetMemo();
  const loaded = modelPool.loadModelPool({ env });
  assert.equal(loaded.source, 'feed');
  assert.equal(loaded.doc.cn_repo_allowlist_families.repo_allowlist_slugs, undefined);
  assert.deepEqual(modelPool.repoAllowlistSlugs({ env }), ['cookys/autopilot', 'cookys/fleet']);
  assert.deepEqual(modelPool.privateLaneCodeFamilies({ env }), ['minimax', 'moonshot']);
});

test('validate rejects a malformed repo_allowlist_slugs or private_lane_code_families', () => {
  assert.equal(modelPool.validate(modelPool.builtinDoc()), '');
  const badSlugs = modelPool.builtinDoc();
  badSlugs.cn_repo_allowlist_families = { ...badSlugs.cn_repo_allowlist_families, repo_allowlist_slugs: 'cookys/fleet' };
  assert.equal(modelPool.validate(badSlugs), 'cn_repo_allowlist_slugs');
  const badFams = modelPool.builtinDoc();
  badFams.cn_repo_allowlist_families = { ...badFams.cn_repo_allowlist_families, private_lane_code_families: ['minimax', 42] };
  assert.equal(modelPool.validate(badFams), 'private_lane_code_families');
});

test('the opencode deepseek hint no longer says "never private repos" (the gate allows allowlisted origins)', () => {
  const doc = modelPool.builtinDoc();
  const rows = doc.role_pools.implementer.cloud;
  const ds = rows.find((r) => r.model === DEEPSEEK);
  assert.ok(ds, 'the deepseek row exists');
  assert.doesNotMatch(ds.hint, /never private repos/);
  assert.match(ds.hint, /cookys\/fleet/);
});
