'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const HOOK = path.join(__dirname, 'dispatch-model-guard.js');

function makeEnv(xdg) {
  const env = { PATH: process.env.PATH, HOME: xdg, XDG_STATE_HOME: xdg, AUTOPILOT_STATE_DIR: path.join(xdg, 'state'), AUTOPILOT_GATE_ASSUME_BLOCK: '1', AUTOPILOT_MECHANICAL_REROUTE: 'off', AUTOPILOT_PACE_FILE: path.join(xdg, 'no-pace.json') };
  return env;
}
function writeTable(xdg, doc) {
  const dir = path.join(xdg, 'fleet');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'route-table.json'), JSON.stringify(doc));
}
function override(role, engines, over = {}) {
  return { id: 'rt-1', role, seats: ['*'], engines, reason: 'test reroute', from: Date.now() - 1000, until: Date.now() + 3600e3, at: Date.now(), ...over };
}
function run(payload, env) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  return { stdout: r.stdout, stderr: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : null };
}
function fresh() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-route-')); }
const brief = (role, extra = '') => `Engine: sonnet | Role: ${role} | Lane: autopilot | Size: M\nUsed-by: n/a test\nFleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\n${extra}Do the work.`;

test('override to claude-native:opus sets model=opus without Model-Reason', () => {
  const xdg = fresh();
  try {
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('review', [{ runner: 'claude-native', model: 'opus' }])] });
    const res = run({ tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: brief('reviewer') } }, makeEnv(xdg));
    assert.equal(res.json.hookSpecificOutput.updatedInput.model, 'opus');
    assert.match(res.stderr, /模型來源=表（暫時改派 rt-1/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('already-routed prompt is not wrapped again (Route-table reroute / scripts/dispatch.js)', () => {
  const xdg = fresh();
  try {
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('impl-M', [{ runner: 'grok', model: 'grok-test' }])] });
    for (const already of ['Route-table reroute: impl-M -> grok:grok-test\n' + brief('implementer'), 'node scripts/dispatch.js 01ARZ3NDEKTSV4RRFFQ69G5FAV M --engine grok:grok-test\n' + brief('implementer')]) {
      const res = run({ tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: already } }, makeEnv(xdg));
      assert.equal(res.json, null, 'already-routed prompt must not be rewritten');
    }
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('brief merely mentioning scripts/dispatch.js (no --engine) is still rerouted', () => {
  const xdg = fresh();
  try {
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('impl-M', [{ runner: 'grok', model: 'grok-test' }])] });
    const prompt = '先看 scripts/dispatch.js 的用法\n' + brief('implementer');
    const res = run({ tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt } }, makeEnv(xdg));
    assert.equal(res.json.hookSpecificOutput.updatedInput.model, 'haiku');
    assert.match(res.json.hookSpecificOutput.updatedInput.prompt, /Route-table reroute/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('non-Claude engine sets model=haiku and prepends reroute instructions', () => {
  const xdg = fresh();
  try {
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('review', [{ runner: 'codex', model: 'gpt-test-1' }])] });
    const res = run({ tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: brief('reviewer') } }, makeEnv(xdg));
    const out = res.json.hookSpecificOutput.updatedInput;
    assert.equal(out.model, 'haiku');
    assert.match(out.prompt, /Route-table reroute/);
    assert.match(out.prompt, /scripts\/dispatch-author\.sh --runner codex --model gpt-test-1 --prompt-file/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('implementer non-Claude reroute uses scripts/dispatch.js', () => {
  const xdg = fresh();
  try {
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('impl-M', [{ runner: 'grok', model: 'grok-test' }])] });
    const res = run({ tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: brief('implementer') } }, makeEnv(xdg));
    const out = res.json.hookSpecificOutput.updatedInput;
    assert.equal(out.model, 'haiku');
    assert.match(out.prompt, /node scripts\/dispatch\.js 01ARZ3NDEKTSV4RRFFQ69G5FAV .* M --engine grok:grok-test/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('expired and missing tables produce byte-identical stdout to no table', () => {
  const xdg = fresh();
  try {
    const payload = { tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: brief('reviewer') } };
    const none = run(payload, makeEnv(xdg));
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('review', [{ runner: 'claude-native', model: 'opus' }], { until: Date.now() - 1000 })] });
    const expired = run(payload, makeEnv(xdg));
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('other-role', [{ runner: 'claude-native', model: 'opus' }])] });
    const other = run(payload, makeEnv(xdg));
    assert.equal(expired.stdout, none.stdout);
    assert.equal(other.stdout, none.stdout);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('stopped engine is not dispatched (fallback, stdout like no table)', () => {
  const xdg = fresh();
  try {
    const payload = { tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: brief('reviewer') } };
    const none = run(payload, makeEnv(xdg));
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('review', [{ runner: 'kimi', model: 'kimi-k2' }])] });
    const stopped = run(payload, makeEnv(xdg));
    assert.equal(stopped.stdout, none.stdout);
    assert.match(stopped.stderr, /改派全被擋/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('output never contains model=inherit', () => {
  const xdg = fresh();
  try {
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('review', [{ runner: 'claude-native', model: 'claude-opus-4-8' }])] });
    const cases = [
      { tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: brief('reviewer') } },
      { tool_name: 'Agent', cwd: xdg, tool_input: { subagent_type: 'general-purpose', prompt: brief('reviewer') } },
    ];
    for (const c of cases) {
      const res = run(c, makeEnv(xdg));
      assert.ok(!/"model"\s*:\s*"inherit"/.test(res.stdout), res.stdout);
    }
    const local = run({ tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: 'Engine: sonnet\nDo work.' } }, { ...makeEnv(xdg), ANTHROPIC_MODEL: 'qwen4-a3b' });
    assert.ok(!/"model"\s*:\s*"inherit"/.test(local.stdout), local.stdout);
    assert.ok(!('model' in (local.json?.hookSpecificOutput?.updatedInput || {})));
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('implementer reroute to a local engine goes through dispatch.js', () => {
  const xdg = fresh();
  try {
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('impl-M', [{ runner: 'local', model: 'glimmer-1.5' }])] });
    const res = run({ tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: brief('implementer') } }, makeEnv(xdg));
    assert.equal(res.json.hookSpecificOutput.updatedInput.model, 'haiku', res.stderr);
    assert.match(res.json.hookSpecificOutput.updatedInput.prompt, /--engine local:glimmer-1\.5/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('a private lane refuses an engine of unknown family: stdout as without a table', () => {
  const xdg = fresh();
  try {
    const prompt = brief('reviewer').replace('Lane: autopilot', 'Lane: cuda');
    const payload = { tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt } };
    const none = run(payload, makeEnv(xdg));
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('review', [{ runner: 'codex', model: 'mystery-1' }])] });
    const blocked = run(payload, makeEnv(xdg));
    assert.equal(blocked.stdout, none.stdout);
    assert.match(blocked.stderr, /改派全被擋：codex:mystery-1 資料類別擋下/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('the default list does not override a model the caller named; the record says so', () => {
  const xdg = fresh();
  try {
    writeTable(xdg, { schema: 'route.v1', defaults: { review: [{ runner: 'claude-native', model: 'opus' }] }, overrides: [] });
    const res = run({ tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: brief('reviewer') } }, makeEnv(xdg));
    assert.ok(!res.json?.hookSpecificOutput?.updatedInput, res.stdout);
    assert.match(res.stderr, /模型來源=備援（保留呼叫端指定的 sonnet/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('claude-native candidate blocked by data class falls through to next candidate', () => {
  const xdg = fresh();
  try {
    // fable passes claudeFamilyOf but its family is unknown to the data-class gate, so it is blocked; opus is next.
    writeTable(xdg, { schema: 'route.v1', defaults: {}, overrides: [override('review', [{ runner: 'claude-native', model: 'fable' }, { runner: 'claude-native', model: 'opus' }])] });
    const res = run({ tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: brief('reviewer') } }, makeEnv(xdg));
    assert.equal(res.json.hookSpecificOutput.updatedInput.model, 'opus');
    assert.match(res.stderr, /模型來源=表（暫時改派 rt-1/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('default non-Claude candidate with caller model keeps caller model, no rewrite', () => {
  const xdg = fresh();
  try {
    writeTable(xdg, { schema: 'route.v1', defaults: { review: [{ runner: 'codex', model: 'gpt-test-1' }] }, overrides: [] });
    const res = run({ tool_name: 'Agent', cwd: xdg, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: brief('reviewer') } }, makeEnv(xdg));
    assert.ok(!res.json?.hookSpecificOutput?.updatedInput, res.stdout);
    assert.match(res.stderr, /模型來源=備援（保留呼叫端指定的 sonnet/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('default non-Claude candidate without caller model still reroutes to haiku', () => {
  const xdg = fresh();
  try {
    writeTable(xdg, { schema: 'route.v1', defaults: { review: [{ runner: 'codex', model: 'gpt-test-1' }] }, overrides: [] });
    const res = run({ tool_name: 'Agent', cwd: xdg, tool_input: { subagent_type: 'general-purpose', prompt: brief('reviewer') } }, makeEnv(xdg));
    assert.equal(res.json.hookSpecificOutput.updatedInput.model, 'haiku', res.stderr);
    assert.match(res.json.hookSpecificOutput.updatedInput.prompt, /--runner codex --model gpt-test-1/);
  } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
});

test('a model-less dispatch without a table records its model source in the usage ledger', () => {
  for (const extra of [{}, { ANTHROPIC_MODEL: 'qwen4-a3b' }]) {
    const xdg = fresh();
    try {
      const env = { ...makeEnv(xdg), AUTOPILOT_DISPATCH_BOARD_PUBLISH: 'off', ...extra };
      run({ tool_name: 'Agent', tool_use_id: 'toolu_src', cwd: xdg, tool_input: { subagent_type: 'general-purpose', prompt: brief('reviewer') } }, env);
      const file = fs.readdirSync(env.AUTOPILOT_STATE_DIR).find((f) => /^dispatch-usage-\d+\.jsonl$/.test(f));
      const row = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_STATE_DIR, file), 'utf8').trim().split('\n').pop());
      assert.match(String(row.model_source), /模型來源=備援/);
    } finally { fs.rmSync(xdg, { recursive: true, force: true }); }
  }
});
