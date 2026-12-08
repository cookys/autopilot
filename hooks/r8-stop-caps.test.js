'use strict';
// R8 S1: with a hung hub (every `fleet` verb blocks 60 s) each Stop hook finishes <= 1.5 s and each UserPromptSubmit
// hook <= 1 s, then follows its existing unknown / fail-open path (a timed-out read is never an empty list).
// Everything runs in a sandbox: HOME, XDG_*, state and live dirs are temp; the fake `fleet` is the only binary reached.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOKS = __dirname;
const SB = fs.mkdtempSync(path.join(os.tmpdir(), 'r8-caps-'));
process.on('exit', () => fs.rmSync(SB, { recursive: true, force: true }));
const BIN = path.join(SB, 'bin'); fs.mkdirSync(BIN);
const LOG = path.join(SB, 'fleet-calls.log');
// exec: a SIGKILL of the pid ends the wait; no orphan child keeps the pipe open.
fs.writeFileSync(path.join(BIN, 'fleet'), '#!/bin/sh\necho "$@" >> "$FAKE_FLEET_LOG"\nexec sleep 60\n', { mode: 0o755 });

const STOP_CAP_MS = 1500;
const PROMPT_CAP_MS = 1000;
let seq = 0;

function env(extra = {}) {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (/^(FLEET|AUTOPILOT_|CLAUDE_CODE_SESSION)/.test(k)) delete e[k];
  const home = path.join(SB, `home${++seq}`);
  const xdg = path.join(SB, `xdg${seq}`);
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(xdg, { recursive: true, mode: 0o700 });
  return {
    ...e, HOME: home, XDG_RUNTIME_DIR: xdg, XDG_STATE_HOME: path.join(xdg, 'state'), AUTOPILOT_LIVE_DIR: path.join(xdg, 'live'),
    AUTOPILOT_HOOK_LOG: 'off', AUTOPILOT_FLEET_READ_CACHE: '0', PATH: `${BIN}:${e.PATH}`, FLEET_BIN: path.join(BIN, 'fleet'),
    FAKE_FLEET_LOG: LOG, CLAUDE_CODE_SESSION_ID: 's-r8', ...extra,
  };
}

function run(file, payload, e) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [path.join(HOOKS, file)], { input: JSON.stringify(payload), encoding: 'utf8', env: e, timeout: 15000 });
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, status: r.status, out: r.stdout || '', err: r.stderr || '' };
}

const ADDR = 'ns/courier/seat--claude';

test('subagent-refill Stop: whoami hangs -> no address -> silent, within the cap', () => {
  const r = run('subagent-refill.js', { hook_event_name: 'Stop', session_id: 's-stop-a' }, env());
  assert.equal(r.status, 0);
  assert.equal(r.out, '');
  assert.ok(r.ms < STOP_CAP_MS, `took ${r.ms} ms`);
  assert.match(fs.readFileSync(LOG, 'utf8'), /whoami/);
});

test('subagent-refill Stop: floor hangs -> advisory, not an empty floor, no block', () => {
  const r = run('subagent-refill.js', { hook_event_name: 'Stop', session_id: 's-stop-b' }, env({ FLEET_ADDRESS: ADDR }));
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.out, /"decision":"block"/);
  assert.ok(r.ms < STOP_CAP_MS, `took ${r.ms} ms`);
  assert.match(fs.readFileSync(LOG, 'utf8'), /patrol floor/);
});

test('subagent-refill UserPromptSubmit: whoami hangs and floor hangs both stay under 1 s', () => {
  for (const extra of [{}, { FLEET_ADDRESS: ADDR }]) {
    const r = run('subagent-refill.js', { hook_event_name: 'UserPromptSubmit', session_id: 's-prompt', prompt: 'hi' }, env(extra));
    assert.equal(r.status, 0);
    assert.equal(r.out, '');
    assert.ok(r.ms < PROMPT_CAP_MS, `took ${r.ms} ms (${Object.keys(extra).join(',') || 'no address'})`);
  }
});

test('fleet-stop: hung `fleet hook stop` -> fail-open exit 0 within the cap', () => {
  const r = run('fleet-stop.js', { hook_event_name: 'Stop', session_id: 's' }, env({ AUTOPILOT_HOOK_FLEET_STOP: '1' }));
  assert.equal(r.status, 0);
  assert.equal(r.out, '');
  assert.ok(r.ms < STOP_CAP_MS, `took ${r.ms} ms`);
});

test('pm-resume-stop: whoami hangs -> not a fleet seat, no reminder, within the cap', () => {
  const r = run('pm-resume-stop.js', { hook_event_name: 'Stop', session_id: 's-resume' }, env({ CLAUDE_CODE_SESSION_ID: 's-resume' }));
  assert.equal(r.status, 0);
  assert.equal(r.out, '');
  assert.ok(r.ms < STOP_CAP_MS, `took ${r.ms} ms`);
});

test('bg-quiet-sweep: hung watch --cancel is bounded and the receipt is still swept', () => {
  const e = env({ CLAUDE_CODE_SESSION_ID: 's-bg' });
  const q = path.join(e.XDG_RUNTIME_DIR, 'autopilot', 'bg-quiet', 's-bg');
  fs.mkdirSync(q, { recursive: true });
  for (const id of ['a', 'b', 'c']) {
    fs.writeFileSync(path.join(q, `${id}.json`), JSON.stringify({ id, watch_id: `w-${id}`, label: id }));
    fs.writeFileSync(path.join(q, `${id}.ok`), JSON.stringify({ id, rc: 0 }));
  }
  for (const ev of ['Stop', 'UserPromptSubmit']) {
    const r = run('bg-quiet-sweep.js', { hook_event_name: ev, session_id: 's-bg' }, e);
    assert.equal(r.status, 0);
    assert.ok(r.ms < (ev === 'Stop' ? STOP_CAP_MS : PROMPT_CAP_MS), `${ev} took ${r.ms} ms`);
    if (ev === 'Stop') assert.deepEqual(fs.readdirSync(q).filter((n) => n.endsWith('.ok')), []);
  }
});

test('cost-tracker: hung whoami + tasks -> row still written, member and fleet_task null, within the cap', () => {
  const e = env({ CLAUDE_CONFIG_DIR: path.join(SB, 'cfg'), AUTOPILOT_ACCOUNT: 'pool-test' });
  fs.mkdirSync(e.CLAUDE_CONFIG_DIR, { recursive: true });
  const tr = path.join(SB, 'tr.jsonl');
  fs.writeFileSync(tr, `${JSON.stringify({ type: 'assistant', requestId: 'r1', message: { id: 'r1', model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 } } })}\n`);
  const r = run('cost-tracker.js', { hook_event_name: 'Stop', session_id: 's-cost', transcript_path: tr, cwd: SB }, e);
  assert.equal(r.status, 0);
  assert.ok(r.ms < STOP_CAP_MS, `took ${r.ms} ms`);
  const lg = spawnSync(process.execPath, ['-e', 'const {costsFileOf}=require(process.argv[1]);process.stdout.write(costsFileOf())', path.join(HOOKS, '..', 'scripts/lib/config-path.js')], { env: e, encoding: 'utf8' }).stdout;
  const last = JSON.parse(fs.readFileSync(lg, 'utf8').trim().split('\n').pop());
  assert.equal(last.member, null);
  assert.equal(last.fleet_task, null);
});

test('pm-backlog-stop-gate: hung `pm status` -> allowed as unknown within the cap', () => {
  const addr = 'ns/courier/pm--claude';
  const r = run('pm-backlog-stop-gate.js', { hook_event_name: 'Stop', session_id: 's-pb', transcript_path: path.join(SB, 'none.jsonl') }, env({ AUTOPILOT_FLEET_ADDRESS: addr }));
  assert.equal(r.status, 0);
  assert.equal(r.out.trim(), '', 'unknown state allows the Stop (tri-state); the unknown_allow audit row is asserted in pm-backlog-stop-gate.test.js');
  assert.ok(r.ms < STOP_CAP_MS, `took ${r.ms} ms`);
});

test('owner-question-guard: hung `task show` costs 1 s in total, the due escape stays closed (block)', () => {
  const ids = ['01M8AAAAAAAAAAAAAAAAAAAAAA', '01M8BBBBBBBBBBBBBBBBBBBBBB', '01M8CCCCCCCCCCCCCCCCCCCCCC'];
  const text = `${ids.map((id) => `task_id=${id} due=2099-01-01`).join(' ')} 可以強制刪嗎？你說可以我再刪。`;
  const tr = path.join(SB, 'oq.jsonl');
  fs.writeFileSync(tr, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } })}\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }, { type: 'text', text }] } })}\n`);
  const r = run('owner-question-guard.js', { hook_event_name: 'Stop', session_id: 's-oq', cwd: SB, transcript_path: tr, stop_hook_active: false }, env());
  assert.equal(r.status, 0);
  assert.match(r.out, /"decision":"block"/);
  assert.ok(r.ms < STOP_CAP_MS, `took ${r.ms} ms`);
});

// R8 acceptance (per-event p95 < 300 ms with the hub hung): the first floor timeout opens the hub-down breaker, so the
// next turns' refill does not wait on the floor again. The read stays live (no cache): it is short-circuited, not served.
test('subagent-refill: after one hung floor read the breaker makes the next Stop and prompt return under 300 ms', () => {
  const e = env({ FLEET_ADDRESS: ADDR });
  const first = run('subagent-refill.js', { hook_event_name: 'Stop', session_id: 's-br' }, e);
  assert.ok(first.ms < STOP_CAP_MS, `first took ${first.ms} ms`);
  const stop = run('subagent-refill.js', { hook_event_name: 'Stop', session_id: 's-br' }, e);
  const prompt = run('subagent-refill.js', { hook_event_name: 'UserPromptSubmit', session_id: 's-br' }, e);
  assert.ok(stop.ms < 300, `second Stop took ${stop.ms} ms`);
  assert.ok(prompt.ms < 300, `prompt took ${prompt.ms} ms`);
  assert.doesNotMatch(stop.out + prompt.out, /本席有 0 張|可開工 0 張/);
});

// R8 probe bound: with the soft-open window over, the one probing Stop / prompt used to take the rest of the 1 s budget
// (every Stop after a >= 10 s turn cost ~1 s). The probe is now bounded by the per-read cap and the hook still allows.
test('subagent-refill: the breaker probe under the Stop / prompt budget stays under 300 ms and keeps the advisory path', () => {
  const e = env({ FLEET_ADDRESS: ADDR });
  const first = run('subagent-refill.js', { hook_event_name: 'Stop', session_id: 's-pr' }, e);
  assert.ok(first.ms < 1200, `first took ${first.ms} ms`);
  const dir = path.join(e.AUTOPILOT_LIVE_DIR, 'fleet-hub-breaker');
  const f = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
  assert.ok(f, 'breaker state written by the cut read');
  const st = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  fs.writeFileSync(path.join(dir, f), JSON.stringify({ ...st, down_until: Date.now() - 1000 }));
  const probe = run('subagent-refill.js', { hook_event_name: 'Stop', session_id: 's-pr' }, e);
  assert.ok(probe.ms < 300, `probing Stop took ${probe.ms} ms`);
  assert.doesNotMatch(probe.out, /"decision":"block"/);
  fs.writeFileSync(path.join(dir, f), JSON.stringify({ ...st, down_until: Date.now() - 1000 }));
  const pp = run('subagent-refill.js', { hook_event_name: 'UserPromptSubmit', session_id: 's-pr' }, e);
  assert.ok(pp.ms < 300, `probing prompt took ${pp.ms} ms`);
  const again = run('subagent-refill.js', { hook_event_name: 'Stop', session_id: 's-pr' }, e);
  assert.ok(again.ms < 300, `Stop after the probe took ${again.ms} ms`);
});
