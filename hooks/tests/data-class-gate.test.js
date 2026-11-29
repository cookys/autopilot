'use strict';
// M1 data-class lane gate: a private lane (and any unregistered lane) is Claude-only at every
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
const LANES = path.join(tmp, 'lanes.json');
fs.writeFileSync(LANES, JSON.stringify({ lanes: {
  priv: { data_class: 'private', origin: 'manual' },
  open: { data_class: 'internal', origin: 'manual' },
} }));
const baseEnv = { ...process.env, AUTOPILOT_DATA_CLASS_LANES_PATH: LANES, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce' };

const DENIED = ['kimi', 'minimax', 'glm-5.4', 'qwen', 'deepseek-v4.1-flash', 'grok-4.7', 'gpt-6.1-terra', 'gemini-4-hydrogen-low', 'agy', 'codex'];
const NON_CLAUDE = DENIED; // private lane: every non-Anthropic engine, including otherwise allowed ones
const CN_DENIED = ['kimi', 'minimax', 'glm-5.4', 'qwen', 'deepseek-v4.1-flash'];

function check(args, env = baseEnv) {
  return spawnSync(process.execPath, [POLICY_JS, 'check-lane', ...args], { env, encoding: 'utf8' });
}

test('private lane refuses every non-Claude engine, allows Claude', () => {
  for (const e of NON_CLAUDE) assert.strictEqual(check(['--lane', 'priv', '--engine', e]).status, 3, `private lane must refuse ${e}`);
  for (const e of ['sonnet', 'opus', 'claude-sonnet-5-5', 'haiku']) assert.strictEqual(check(['--lane', 'priv', '--engine', e]).status, 0, e);
});

test('unregistered or missing lane is private (fail-closed)', () => {
  assert.strictEqual(check(['--lane', 'nobody', '--engine', 'codex']).status, 3);
  assert.strictEqual(check(['--engine', 'codex']).status, 3);
  assert.strictEqual(check(['--lane', 'priv', '--engine', 'codex', '--model', 'sonnet']).status, 3, 'every name must be Claude');
});

test('internal lane refuses the deny families, allows allowlisted ones (agy resolves to Gemini)', () => {
  for (const e of CN_DENIED) assert.strictEqual(check(['--lane', 'open', '--engine', e]).status, 3, e);
  for (const e of ['sonnet', 'codex', 'grok-4.7', 'agy', 'gemini-4-hydrogen-low']) assert.strictEqual(check(['--lane', 'open', '--engine', e]).status, 0, e);
});

test('brief Lane header drives the verdict (the rail path, --prompt-file)', () => {
  const brief = (lane) => {
    const f = path.join(tmp, `brief-${lane}.md`);
    fs.writeFileSync(f, `Engine: sonnet\nRole: inventory\nLane: ${lane}\nSize: S\n\nbody\n`);
    return f;
  };
  assert.strictEqual(check(['--prompt-file', brief('priv'), '--engine', 'gpt-6.1-terra']).status, 3);
  assert.strictEqual(check(['--prompt-file', brief('open'), '--engine', 'gpt-6.1-terra']).status, 0);
  assert.strictEqual(check(['--prompt-file', path.join(tmp, 'missing.md'), '--engine', 'codex']).status, 3, 'unreadable brief = private');
});

test('rail wiring pin: both the normal route and the shed pre-check call check-lane', () => {
  const src = fs.readFileSync(RAIL, 'utf8');
  assert.strictEqual((src.match(/data-class-policy\.js" check-lane/g) || []).length, 2);
});

test('shed routing (fleet-dispatch-class) skips a private lane with reason=data_class; internal lane still routes', () => {
  const { applyShedRouting } = require(path.join(ROOT, 'hooks', 'fleet-dispatch-class.js'));
  const bm = path.join(tmp, 'burn-more.json');
  const at = new Date().toISOString();
  fs.writeFileSync(bm, JSON.stringify({ schema: 'capacity.burn_more/1', run_id: 'bm-dcg', generated_at: at,
    shed: { pools: [{ pool: 'p', seats: ['s'] }], rules: { mechanical_classes: ['文件'], targets_in_order: ['codex'], keep_on_origin: [], prefer: 'x' } } }));
  const saved = { ...process.env };
  Object.assign(process.env, { AUTOPILOT_DATA_CLASS_LANES_PATH: LANES, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce', AUTOPILOT_BURN_MORE: bm, AUTOPILOT_SHED_ROUTE: '1' });
  try {
    const mk = (lane) => `Engine: sonnet\nRole: inventory\nSize: S\nLane: ${lane}\nInventory files.`;
    assert.match(applyShedRouting({ task: mk('priv') }), /Shed: skipped reason=data_class/);
    assert.match(applyShedRouting({ task: mk('open') }), /Shed: hit engine=codex/);
    process.env.AUTOPILOT_DATA_CLASS_LANE_MODE = 'shadow';
    assert.match(applyShedRouting({ task: mk('priv') }), /Shed: hit engine=codex/, 'negative control: shadow lets the same private brief through');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('negative controls: shadow and off allow what enforce refuses', () => {
  const args = ['--lane', 'priv', '--engine', 'codex'];
  assert.strictEqual(check(args).status, 3);
  assert.strictEqual(check(args, { ...baseEnv, AUTOPILOT_DATA_CLASS_LANE_MODE: 'shadow' }).status, 0);
  assert.match(check(args, { ...baseEnv, AUTOPILOT_DATA_CLASS_LANE_MODE: 'shadow' }).stderr, /shadow\] would refuse/);
  assert.strictEqual(check(args, { ...baseEnv, AUTOPILOT_DATA_CLASS_LANE_MODE: 'off' }).status, 0);
});

test('missing registry file is fail-closed (exit 3)', () => {
  assert.strictEqual(check(['--lane', 'open', '--engine', 'sonnet'], { ...baseEnv, AUTOPILOT_DATA_CLASS_LANES_PATH: path.join(tmp, 'nope.json') }).status, 3);
});

test('private lane: a Claude-named model on a non-Claude endpoint is refused (endpoint receives the prompt)', () => {
  for (const ep of ['glm-zai', 'minimax', 'codex', 'qwen_local']) {
    assert.strictEqual(check(['--lane', 'priv', '--engine', 'claude-sonnet-4-5', '--endpoint', ep]).status, 3, `private lane must refuse endpoint ${ep}`);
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
  assert.strictEqual(check(['--lane', 'priv', '--engine', 'claude-opus-4-7', '--endpoint', 'cc-shim']).status, 3);
  assert.strictEqual(check(['--lane', 'priv', '--engine', 'claude-opus-4-7']).status, 0, 'native Claude runner, no endpoint, still passes');
});
