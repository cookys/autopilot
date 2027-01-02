'use strict';
// Tests for the --switch-engine free-slot pre-check (Fleet-Task
// 01MAQ031YN7KN6CV80WHQQY7DN): a named local engine at full concurrency switches
// to the next local engine with a free slot; a failed slot query, an all-full
// chain or a free named seat keeps the named engine. Slot answers are faked
// through AUTOPILOT_LOCAL_SLOTS_CMD; no test reads the real home or endpoints.
// Like local-impl-slot-pool.test.js this file runs without the isolate-self
// re-exec: every child env is built from nothing (host endpoint keys dropped),
// so nothing host-owned can leak into a run.
require('./test-tmp').isolateTmp('liss-');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { switchEngineFor, runSlotsCmd, freeFromSlotsDoc, switchCandidate } = require('./local-impl-slot');

let rrSeq = 0;
function switchEnv(slotsDocOrCmd, extra = {}) {
  const env = {
    ...process.env,
    AUTOPILOT_LOCAL_SLOT_RR_FILE: fs.mkdtempSync(path.join(os.tmpdir(), 'lis-switch-')) + `/rr-${++rrSeq}.json`,
    AUTOPILOT_CONFIG_FILE: path.join(os.tmpdir(), 'local-impl-slot-switch-missing-config.json'),
  };
  for (const k of Object.keys(env)) if (k.startsWith('AUTOPILOT_ENDPOINT_')) delete env[k];
  if (typeof slotsDocOrCmd === 'string') env.AUTOPILOT_LOCAL_SLOTS_CMD = slotsDocOrCmd;
  else if (slotsDocOrCmd) env.AUTOPILOT_LOCAL_SLOTS_CMD = `printf '%s\\n' '${JSON.stringify(slotsDocOrCmd)}'`;
  else delete env.AUTOPILOT_LOCAL_SLOTS_CMD;
  return { env, cfg: {} , ...extra };
}

function cleanup(env) {
  try { fs.rmSync(path.dirname(env.AUTOPILOT_LOCAL_SLOT_RR_FILE), { recursive: true, force: true }); } catch { /* best effort */ }
}

// Gateway-shaped slots answer: one backend per local engine, free_for_caller carries fullness.
function gatewayDoc({ a3b = 0, glimmer = 38, glm = 12, qwen27 = 13 } = {}) {
  return { endpoints: [
    { id: 'qwen4-35b-a3b', state: 'up', models: { 'qwen4-a3b': {} }, in_flight: 32 - a3b, cap: { effective: 32 }, free_for_caller: a3b },
    { id: 'glimmer-1.5', state: 'up', models: { 'glimmer-1.5': {} }, in_flight: 39 - glimmer, cap: { effective: 39 }, free_for_caller: glimmer },
    { id: 'glm-a', state: 'up', models: { 'GLM-5.3-Flash': {} }, in_flight: 14 - glm, cap: { effective: 14 }, free_for_caller: glm },
    { id: 'qwen-27b', state: 'up', models: { 'qwen-local': {} }, in_flight: 14 - qwen27, cap: { effective: 14 }, free_for_caller: qwen27 },
  ] };
}

const NAMED_A3B = { model: 'qwen4-a3b', endpoint: 'qwen4_35b_local' };

test('a3b full switches to Glimmer', async () => {
  const { env, cfg } = switchEnv(gatewayDoc({ a3b: 0, glimmer: 38 }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
    assert.equal(r.switch, true);
    assert.equal(r.detail, 'named_full');
    assert.equal(r.from.model, 'qwen4-a3b');
    assert.equal(r.to.endpoint, 'llmgw');
    assert.equal(r.to.model, 'glimmer-1.5');
    assert.equal(r.to.sandbox, 'bwrap');
    assert.equal(r.free, 38);
  } finally { cleanup(env); }
});

test('a3b and Glimmer full switch to qwen_local (next free in the current S order)', async () => {
  const { env, cfg } = switchEnv(gatewayDoc({ a3b: 0, glimmer: 0, qwen27: 3 }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
    assert.equal(r.switch, true);
    assert.equal(r.to.endpoint, 'qwen_local');
    assert.equal(r.to.model, switchCandidate('qwen_local').model);
    assert.equal(r.to.sandbox, switchCandidate('qwen_local').sandbox);
  } finally { cleanup(env); }
});

test('glm_local is never picked even when it has a free slot', async () => {
  // a3b and Glimmer full, qwen_local full, only the retired glm_local backend free.
  const { env, cfg } = switchEnv(gatewayDoc({ a3b: 0, glimmer: 0, glm: 12, qwen27: 0 }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
    assert.equal(r.switch, false);
    assert.equal(r.detail, 'all_full');
    assert.equal(r.to, null);
    assert.ok(!('glm_local' in r.states), 'retired endpoint is not a chain candidate');
  } finally { cleanup(env); }
});

test('all local engines full keeps the named engine (negative control: no switch when nothing is free)', async () => {
  const { env, cfg } = switchEnv(gatewayDoc({ a3b: 0, glimmer: 0, glm: 0, qwen27: 0 }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
    assert.equal(r.switch, false);
    assert.equal(r.detail, 'all_full');
    assert.equal(r.to, null);
  } finally { cleanup(env); }
});

test('a failed slot query keeps the named engine', async () => {
  const { env, cfg } = switchEnv('exit 3');
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
    assert.equal(r.switch, false);
    assert.equal(r.detail, 'slot_query_failed');
  } finally { cleanup(env); }
});

test('a free named seat is kept (no switch)', async () => {
  const { env, cfg } = switchEnv(gatewayDoc({ a3b: 5 }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
    assert.equal(r.switch, false);
    assert.equal(r.detail, 'named_free');
  } finally { cleanup(env); }
});

test('M size named Glimmer full switches to 27B (PM 2026-12-30 divert), never onto a3b', async () => {
  const { env, cfg } = switchEnv(gatewayDoc({ a3b: 7, glimmer: 0, glm: 2 }));
  try {
    const r = await switchEngineFor({ model: 'glimmer-1.5', endpoint: 'llmgw', size: 'M', env, cfg });
    assert.equal(r.switch, true);
    assert.equal(r.to.endpoint, 'qwen_local');
    assert.notEqual(r.to.endpoint, 'qwen4_35b_local');
  } finally { cleanup(env); }
});

test('concurrent picks rotate through the shared round-robin state file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-switch-rr-'));
  try {
    const rrFile = path.join(dir, 'rr.json');
    fs.writeFileSync(rrFile, `${JSON.stringify({ family: 'llmgw' })}\n`);
    const { env, cfg } = switchEnv(gatewayDoc({ a3b: 0, glimmer: 38, qwen27: 13 }), {});
    env.AUTOPILOT_LOCAL_SLOT_RR_FILE = rrFile;
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
    // llmgw was the previous pick: the rotation moves qwen_local ahead of it.
    assert.equal(r.switch, true);
    assert.equal(r.to.endpoint, 'qwen_local');
    assert.equal(JSON.parse(fs.readFileSync(rrFile, 'utf8')).family, 'qwen_local');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a candidate the slots answer does not name is unknown, not full', () => {
  const doc = gatewayDoc({ a3b: 0 });
  delete doc.endpoints[2]; // no GLM backend in the answer
  const needles = ['glm_local', 'GLM-5.3-Flash'];
  assert.equal(freeFromSlotsDoc(doc, needles), null);
});

test('runSlotsCmd treats a payload with its own error field as data, not a fetch failure', () => {
  const run = runSlotsCmd(`printf '%s\\n' '${JSON.stringify({ error: 'backend_degraded', endpoints: [] })}'`, { ...process.env });
  assert.equal(run.error, undefined);
  assert.equal(run.doc.error, 'backend_degraded');
});

// State-aware tests (Fleet-Task 01MAQ031YN7KN6CV80WHQQY7DN, the 503 "paused" incident):
// a named engine whose gateway state is not `up` (paused / down / draining, or absent from
// the answer) is unusable BEFORE any full/free reading, switches even under --pin-reason,
// and --assume-dead models the mid-run death (the worker already saw the 503).
function gatewayStates({ a3b = 'up', glimmer = 'up', glm = 'up', qwen27 = 'up', drop = [],
  free = { a3b: 0, glimmer: 38, glm: 12, qwen27: 13 } } = {}) {
  const doc = gatewayDoc(free);
  const byId = { 'qwen4-35b-a3b': a3b, 'glimmer-1.5': glimmer, 'glm-a': glm, 'qwen-27b': qwen27 };
  const out = [];
  for (const ep of doc.endpoints) {
    if (drop.includes(ep.id)) continue;
    if (byId[ep.id] && byId[ep.id] !== 'up') ep.state = byId[ep.id];
    out.push(ep);
  }
  return { endpoints: out };
}

test('a named engine paused switches even under --pin-reason (停收 beats the pin)', async () => {
  const { env, cfg } = switchEnv(gatewayStates({ a3b: 'paused', glimmer: 'up' }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg, pinned: true });
    assert.equal(r.switch, true);
    assert.equal(r.detail, 'named_paused');
    assert.equal(r.to.endpoint, 'llmgw');
    assert.equal(r.states['qwen4_35b_local'], 'paused');
  } finally { cleanup(env); }
});

test('a named engine merely full under --pin-reason keeps the named engine (original behavior)', async () => {
  const { env, cfg } = switchEnv(gatewayStates({ a3b: 'up', free: { a3b: 0, glimmer: 38, glm: 12, qwen27: 13 } }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg, pinned: true });
    assert.equal(r.switch, false);
    assert.equal(r.detail, 'named_pinned_full');
    assert.equal(r.to, null);
  } finally { cleanup(env); }
});

test('down and draining named engines switch too', async () => {
  for (const state of ['down', 'draining']) {
    const { env, cfg } = switchEnv(gatewayStates({ a3b: state, glimmer: 'up' }));
    try {
      const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
      assert.equal(r.switch, true, state);
      assert.equal(r.detail, 'named_paused', state);
      assert.equal(r.states['qwen4_35b_local'], state, state);
    } finally { cleanup(env); }
  }
});

test('a named engine the slots answer does not list counts as unusable and switches', async () => {
  const { env, cfg } = switchEnv(gatewayStates({ drop: ['qwen4-35b-a3b'] }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
    assert.equal(r.switch, true);
    assert.equal(r.states['qwen4_35b_local'], 'absent');
  } finally { cleanup(env); }
});

test('paused chain engines are skipped for the first free one', async () => {
  const { env, cfg } = switchEnv(gatewayStates({ a3b: 'paused', glimmer: 'paused', qwen27: 'up' }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
    assert.equal(r.switch, true);
    assert.equal(r.to.endpoint, 'qwen_local');
  } finally { cleanup(env); }
});

test('every engine paused: no switch, the record names each engine state', async () => {
  const { env, cfg } = switchEnv(gatewayStates({ a3b: 'paused', glimmer: 'down', qwen27: 'paused' }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg });
    assert.equal(r.switch, false);
    assert.equal(r.detail, 'all_unavailable');
    assert.equal(r.states.qwen4_35b_local, 'paused');
    assert.equal(r.states.llmgw, 'down');
    assert.equal(r.states.qwen_local, 'paused');
    assert.ok(!('glm_local' in r.states));
  } finally { cleanup(env); }
});

test('assumeDead (mid-run 503): the named seat switches even when slots still read free', async () => {
  const { env, cfg } = switchEnv(gatewayStates({ a3b: 'up', free: { a3b: 5, glimmer: 2, glm: 12, qwen27: 13 } }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg, assumeDead: true });
    assert.equal(r.switch, true);
    assert.equal(r.to.endpoint, 'llmgw');
  } finally { cleanup(env); }
});

test('assumeDead never picks an engine the chain already tried', async () => {
  const { env, cfg } = switchEnv(gatewayStates({ a3b: 'up', free: { a3b: 5, glimmer: 2, glm: 3, qwen27: 13 } }));
  try {
    const r = await switchEngineFor({ ...NAMED_A3B, size: 'S', env, cfg, assumeDead: true, skipEndpoints: ['llmgw'] });
    assert.equal(r.switch, true);
    assert.equal(r.to.endpoint, 'qwen_local');
    assert.equal(r.states.llmgw, 'tried');
  } finally { cleanup(env); }
});

// Shell side: local_paused_next_retry in dispatch-hetero.sh — the mid-run handoff. The
// function is extracted from the script (repo pattern: endpoint-classification test) and
// runs against the REAL local-impl-slot.js with a fake gateway command; the re-exec tail
// and the fleet-ticket writer are stubs that record their arguments.
const HETERO_SH = path.join(__dirname, '..', 'dispatch-hetero.sh');

function extractSlice(startMarker, endMarker) {
  const src = fs.readFileSync(HETERO_SH, 'utf8');
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a);
  assert.ok(a >= 0 && b > a, `extraction slice ${startMarker} .. ${endMarker} not found`);
  return src.slice(a, b);
}

function runPausedRetry(opts) {
  const { slotsDoc, vars, wt, selfDir } = opts;
  const fn = extractSlice('local_paused_next_retry() {', '_wt_instance_hash() {');
  const wtHash = extractSlice('_wt_instance_hash() {', 'die_dev_flow_admission() {');
  const argsFile = path.join(wt, '..', 'reexec-args');
  const envFile = path.join(wt, '..', 'envdump');
  const failLineFile = path.join(wt, '..', 'failline');
  const harness = `${fn}
${wtHash}
# test stubs: record instead of exec / write to the fleet
_reexec_self_after_lock_release() { printf '%s\\n' "$@" > "${argsFile}"; declare -p AUTOPILOT_LOCAL_PAUSED_NEXT AUTOPILOT_LOCAL_FALLBACK_PRESET LOCAL_BUSY_REDISPATCH > "${envFile}" 2>&1; }
record_task_fail_line() { printf '%s\\n' "$1|$2|$3" > "${failLineFile}"; }
release_local_lease() { return 0; }
${vars}
local_paused_next_retry
rc=$?
printf 'rc=%s' "$rc"
printf '\\nerr=%s' "\${OUTCOME_ERR:-}"
`;
  const r = spawnSync('bash', ['-c', harness], {
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      PATH: process.env.PATH,
      SELF_DIR: selfDir || path.join(__dirname, '..'),
      AUTOPILOT_LOCAL_SLOTS_CMD: `printf '%s\\n' '${JSON.stringify(slotsDoc)}'`,
      TMPDIR: wt,
    },
  });
  return { r, argsFile, envFile, failLineFile };
}

const GLIMMER_DEAD = { model: 'glimmer-1.5', endpoint: 'llmgw' };

test('shell: mid-run pause hands the task to the next free local engine on the SAME worktree', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-shell-'));
  const wt = path.join(base, 'wt');
  fs.mkdirSync(wt);
  try {
    // Committed + dirty content must survive the handoff untouched.
    execFileSync('git', ['init', '-q', wt]);
    execFileSync('git', ['-C', wt, 'config', 'user.email', 'fixture@autopilot.invalid']);
    execFileSync('git', ['-C', wt, 'config', 'user.name', 'fixture']);
    execFileSync('git', ['-C', wt, 'commit', '--allow-empty', '-q', '-m', 'base']);
    fs.writeFileSync(path.join(wt, 'half-done.txt'), 'edits from the dead engine\n');
    const { r, argsFile, envFile, failLineFile } = runPausedRetry({
      slotsDoc: gatewayStates({ a3b: 'paused', glimmer: 'paused', qwen27: 'up', free: { a3b: 0, glimmer: 0, glm: 3, qwen27: 13 } }),
      vars: [
        'OUTCOME_STATUS=engine_unavailable',
        'CLASSIFIED_ERROR=endpoint_busy',
        'OUTCOME_ERR="engine unavailable (endpoint_busy): worker exited non-zero; 503 paused"',
        'LOCAL_RUNNER=1 MODEL_SUPPLIED=1 LOCAL_BUSY_REDISPATCH=0',
        `MODEL="${GLIMMER_DEAD.model}" ENDPOINT="${GLIMMER_DEAD.endpoint}"`,
        'RUNNER=local DISPATCH_SIZE_VALUE=S',
        'LOCAL_FALLBACK_JSON=null',
        `WT="${wt}"`,
        'WT_LOCK_FD="" WT_BUDGET_LOCK_FD="" WORKTREE_ROOT_RUN_ID=""',
        'ORIG_ARGS=(--runner local --model glimmer-1.5 --endpoint llmgw --branch feat/x)',
        'HETERO_FLEET_TASK_ID=01MAQ031YN7KN6CV80WHQQY7DN',
      ].join('\n'),
      wt,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /rc=0/);
    const args = fs.readFileSync(argsFile, 'utf8');
    assert.match(args, new RegExp(`--reuse-worktree\\n${wt}`));
    assert.match(args, /--expected-worktree-instance\n[0-9a-f]{64}/);
    assert.match(args, new RegExp(`--model\\n${switchCandidate('qwen_local').model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(args, /--endpoint\nqwen_local/);
    assert.match(args, /--branch\nfeat\/x/);
    // The original engine stays in argv only via --runner local; its dead model is gone.
    assert.doesNotMatch(args, /glimmer-1\.5/);
    // Nothing was reaped: committed and working-tree changes survive.
    assert.equal(fs.readFileSync(path.join(wt, 'half-done.txt'), 'utf8'), 'edits from the dead engine\n');
    assert.equal(execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD']).toString().length, 41);
    // Tried list + hop record + one-redispatch guard travel to the child.
    const envDump = fs.readFileSync(envFile, 'utf8');
    assert.match(envDump, /AUTOPILOT_LOCAL_PAUSED_NEXT="?llmgw"?/);
    assert.match(envDump, /LOCAL_BUSY_REDISPATCH="?1"?/);
    const preset = JSON.parse(envDump.match(/AUTOPILOT_LOCAL_FALLBACK_PRESET="?(\{.*\})"?/)[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
    assert.equal(preset.reason, 'engine_paused_midrun');
    assert.match(preset.error, /503 paused/);
    assert.ok(preset.error.length <= 200);
    assert.match(preset.from, /glimmer-1\.5@llmgw/);
    assert.match(preset.to, new RegExp(`${switchCandidate('qwen_local').model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@qwen_local`));
    // The ticket line names the three things: original engine, error, who took over.
    const failLine = fs.readFileSync(failLineFile, 'utf8');
    assert.match(failLine, new RegExp(`engine_unavailable\\|\\|local paused-switch: glimmer-1\\.5@llmgw endpoint_busy.*-> ${switchCandidate('qwen_local').model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@qwen_local`));
  } finally { fs.rmSync(path.join(wt, '..'), { recursive: true, force: true }); }
});

test('shell: the next engine\'s registered sandbox replaces the caller\'s --sandbox on the handoff', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-shell-'));
  const wt = path.join(base, 'wt');
  fs.mkdirSync(wt);
  try {
    const { r, argsFile } = runPausedRetry({
      slotsDoc: gatewayStates({ a3b: 'paused', glimmer: 'paused', glm: 'up', free: { a3b: 0, glimmer: 0, glm: 3, qwen27: 13 } }),
      vars: [
        'OUTCOME_STATUS=engine_unavailable',
        'CLASSIFIED_ERROR=endpoint_busy',
        'OUTCOME_ERR="engine unavailable (endpoint_busy): worker exited non-zero; 503 paused"',
        'LOCAL_RUNNER=1 MODEL_SUPPLIED=1 LOCAL_BUSY_REDISPATCH=0',
        `MODEL="${GLIMMER_DEAD.model}" ENDPOINT="${GLIMMER_DEAD.endpoint}"`,
        'RUNNER=local DISPATCH_SIZE_VALUE=S',
        'LOCAL_FALLBACK_JSON=null',
        `WT="${wt}"`,
        'WT_LOCK_FD="" WT_BUDGET_LOCK_FD="" WORKTREE_ROOT_RUN_ID=""',
        // The caller's --sandbox belongs to the engine that just died; qwen_local's
        // registered sandbox (real routing table / registry) must win.
        'ORIG_ARGS=(--runner local --model glimmer-1.5 --endpoint llmgw --sandbox off --branch feat/x)',
        'HETERO_FLEET_TASK_ID=01MAQ031YN7KN6CV80WHQQY7DN',
      ].join('\n'),
      wt,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /rc=0/);
    const args = fs.readFileSync(argsFile, 'utf8');
    assert.match(args, new RegExp(`--model\\n${switchCandidate('qwen_local').model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(args, /--endpoint\nqwen_local/);
    assert.match(args, new RegExp(`--sandbox\\n${switchCandidate('qwen_local').sandbox}`));
    assert.doesNotMatch(args, /--sandbox\noff/);
  } finally { fs.rmSync(path.join(wt, '..'), { recursive: true, force: true }); }
});

test('shell: no sandbox registered for the next engine keeps the caller\'s --sandbox (never drops to no sandbox)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-shell-'));
  const wt = path.join(base, 'wt');
  fs.mkdirSync(wt);
  // Slot-tool stub whose switch answer names the next engine but registers no
  // sandbox: the rebuild must keep the caller's own --sandbox, not strip it.
  const fakeSelf = path.join(base, 'self');
  fs.mkdirSync(path.join(fakeSelf, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(fakeSelf, 'lib', 'local-impl-slot.js'),
    `process.stdout.write(JSON.stringify({switch:true,to:{model:${JSON.stringify(switchCandidate('qwen_local').model)},endpoint:"qwen_local"}}))\n`);
  try {
    const { r, argsFile } = runPausedRetry({
      slotsDoc: gatewayStates({ a3b: 'paused', glimmer: 'paused', glm: 'up', free: { a3b: 0, glimmer: 0, glm: 3, qwen27: 13 } }),
      vars: [
        'OUTCOME_STATUS=engine_unavailable',
        'CLASSIFIED_ERROR=endpoint_busy',
        'OUTCOME_ERR="engine unavailable (endpoint_busy): worker exited non-zero; 503 paused"',
        'LOCAL_RUNNER=1 MODEL_SUPPLIED=1 LOCAL_BUSY_REDISPATCH=0',
        `MODEL="${GLIMMER_DEAD.model}" ENDPOINT="${GLIMMER_DEAD.endpoint}"`,
        'RUNNER=local DISPATCH_SIZE_VALUE=S',
        'LOCAL_FALLBACK_JSON=null',
        `WT="${wt}"`,
        'WT_LOCK_FD="" WT_BUDGET_LOCK_FD="" WORKTREE_ROOT_RUN_ID=""',
        'ORIG_ARGS=(--runner local --model glimmer-1.5 --endpoint llmgw --sandbox off --branch feat/x)',
        'HETERO_FLEET_TASK_ID=01MAQ031YN7KN6CV80WHQQY7DN',
      ].join('\n'),
      wt,
      selfDir: fakeSelf,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /rc=0/);
    const args = fs.readFileSync(argsFile, 'utf8');
    assert.match(args, new RegExp(`--model\\n${switchCandidate('qwen_local').model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(args, /--endpoint\nqwen_local/);
    assert.match(args, /--sandbox\noff/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('shell: every local engine paused ends the round naming each engine state, no re-exec', () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-shell-'));
  try {
    const { r, argsFile, envFile } = runPausedRetry({
      slotsDoc: gatewayStates({ a3b: 'paused', glimmer: 'down', qwen27: 'paused' }),
      vars: [
        'OUTCOME_STATUS=engine_unavailable',
        'CLASSIFIED_ERROR=overloaded',
        'OUTCOME_ERR="engine unavailable (overloaded)"',
        'LOCAL_RUNNER=1 MODEL_SUPPLIED=1 LOCAL_BUSY_REDISPATCH=0',
        `MODEL="${GLIMMER_DEAD.model}" ENDPOINT="${GLIMMER_DEAD.endpoint}"`,
        'RUNNER=local DISPATCH_SIZE_VALUE=S',
        'LOCAL_FALLBACK_JSON=null',
        `WT="${wt}"`,
        'WT_LOCK_FD="" WT_BUDGET_LOCK_FD="" WORKTREE_ROOT_RUN_ID=""',
        'ORIG_ARGS=(--runner local --model glimmer-1.5 --endpoint llmgw)',
      ].join('\n'),
      wt,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /rc=1/); // the engine_unavailable result stands
    assert.ok(!fs.existsSync(argsFile), 'no re-exec when the whole chain is paused');
    assert.match(r.stdout, /err=.*qwen4_35b_local=paused/);
    assert.match(r.stdout, /llmgw=down/);
    assert.match(r.stdout, /qwen_local=paused/);
  } finally { fs.rmSync(wt, { recursive: true, force: true }); }
});

test('shell: non-pause classes (quota) do not take the paused-switch path', () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-shell-'));
  try {
    const { r, argsFile } = runPausedRetry({
      slotsDoc: gatewayStates({}),
      vars: [
        'OUTCOME_STATUS=engine_unavailable',
        'CLASSIFIED_ERROR=quota_exhausted',
        'LOCAL_RUNNER=1 MODEL_SUPPLIED=1 LOCAL_BUSY_REDISPATCH=0',
        `MODEL="${GLIMMER_DEAD.model}" ENDPOINT="${GLIMMER_DEAD.endpoint}"`,
        'RUNNER=local DISPATCH_SIZE_VALUE=S',
        `WT="${wt}"`,
        'ORIG_ARGS=(--runner local --model glimmer-1.5 --endpoint llmgw)',
      ].join('\n'),
      wt,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /rc=1/);
    assert.ok(!fs.existsSync(argsFile), 'quota deaths belong to the local-busy chain, not this one');
  } finally { fs.rmSync(wt, { recursive: true, force: true }); }
});

test('CLI --switch-engine accepts --pinned / --assume-dead / --skip-endpoint', () => {
  const doc = gatewayStates({ a3b: 'paused', glimmer: 'up' });
  const stdout = execFileSync('node', [path.join(__dirname, 'local-impl-slot.js'), '--switch-engine', '--model', 'qwen4-a3b', '--endpoint', 'qwen4_35b_local', '--size', 'S', '--pinned'], {
    encoding: 'utf8',
    env: { ...process.env, AUTOPILOT_LOCAL_SLOTS_CMD: `printf '%s\\n' '${JSON.stringify(doc)}'`, AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(os.tmpdir(), `lis-cli-pin-${process.pid}.json`) },
  }).trim();
  const o = JSON.parse(stdout.split('\n').pop());
  assert.equal(o.switch, true);
  assert.equal(o.detail, 'named_paused');
});

test('CLI --assume-dead with --skip-endpoint', () => {
  const doc = gatewayStates({ a3b: 'up', free: { a3b: 5, glimmer: 2, glm: 3, qwen27: 13 } });
  const stdout = execFileSync('node', [path.join(__dirname, 'local-impl-slot.js'), '--switch-engine', '--model', 'qwen4-a3b', '--endpoint', 'qwen4_35b_local', '--assume-dead', '--skip-endpoint', 'llmgw'], {
    encoding: 'utf8',
    env: { ...process.env, AUTOPILOT_LOCAL_SLOTS_CMD: `printf '%s\\n' '${JSON.stringify(doc)}'`, AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(os.tmpdir(), `lis-cli-dead-${process.pid}.json`) },
  }).trim();
  const o = JSON.parse(stdout.split('\n').pop());
  assert.equal(o.switch, true);
  assert.equal(o.to.endpoint, 'qwen_local');
});

test('CLI --switch-engine prints the decision JSON on one line', () => {
  const doc = gatewayDoc({ a3b: 0, glimmer: 38 });
  const stdout = execFileSync('node', [path.join(__dirname, 'local-impl-slot.js'), '--switch-engine', '--model', 'qwen4-a3b', '--endpoint', 'qwen4_35b_local', '--size', 'S'], {
    encoding: 'utf8',
    env: { ...process.env, AUTOPILOT_LOCAL_SLOTS_CMD: `printf '%s\\n' '${JSON.stringify(doc)}'`, AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(os.tmpdir(), `lis-cli-rr-${process.pid}.json`) },
  }).trim();
  const o = JSON.parse(stdout.split('\n').pop());
  assert.equal(o.switch, true);
  assert.equal(o.to.endpoint, 'llmgw');
  assert.equal(o.from.model, 'qwen4-a3b');
});
