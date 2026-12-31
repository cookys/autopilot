'use strict';
// hooks/knowledge-start.js (Fleet-Task 01MB001WDZ2GFREYMG8AYNV0H9): the task text kept
// at dispatch reaches the sub-agent it started, once, on its first tool call.
// A fake `fleet` answers on PATH; the real library is never touched.
// Run: node --test hooks/knowledge-start.test.js < /dev/null
require('../scripts/lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { mkTestTmp } = require('../scripts/lib/test-tmp');

const HOOK = path.join(__dirname, 'knowledge-start.js');
const PREFILTER = path.join(__dirname, 'knowledge-start.sh');

const FAKE = `#!/usr/bin/env node
const term = process.argv[3].toLowerCase();
const all = Array.from({ length: 12 }, (_, i) => ({ question: 'note for case_' + i + '_id', way: 'way ' + i, source: 'docs/n.md', scope: '', status: '走通', visibility: '機隊', author: 't' }));
process.stdout.write(JSON.stringify(all.filter((e) => e.question.toLowerCase().includes(term))));
`;

function world() {
  const root = mkTestTmp('kdeliver-');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'fleet'), FAKE, { mode: 0o755 });
  const state = path.join(root, 'state');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_STATE_DIR: state, HOME: root };
  for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL']) delete env[k];
  return { root, state, env };
}
const base = (w, session) => ({ session_id: session, transcript_path: path.join(w.root, `${session}.jsonl`), cwd: w.root });
const run = (w, mode, payload) => spawnSync('node', [HOOK, mode], { input: JSON.stringify(payload), encoding: 'utf8', env: w.env });
function dispatch(w, session, toolUse, prompt) {
  const r = run(w, 'capture', { ...base(w, session), hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: toolUse, tool_input: { prompt } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
}
function meta(w, session, agent, toolUseId, more = {}) {
  const dir = path.join(w.root, session, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `agent-${agent}.meta.json`), JSON.stringify({ toolUseId, model: 'claude-sonnet-5-6', ...more }));
}
const call = (w, session, agent) => ({ ...base(w, session), hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'toolu_r', agent_id: agent, agent_type: 'general-purpose' });
const context = (stdout) => (stdout ? JSON.parse(stdout).hookSpecificOutput.additionalContext : '');
const records = (w) => {
  try { return fs.readFileSync(path.join(w.state, 'knowledge-lookup.jsonl'), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; }
};
const pending = (w, session) => {
  try { return fs.readdirSync(path.join(w.state, 'knowledge-pending', session)); } catch { return []; }
};

test('kept 0600, delivered once on the first tool call, then removed; the record holds no task text', () => {
  const w = world();
  dispatch(w, 's1', 'toolu_a', '修 case_1_id 那個坑 SECRETLESS-BODY\nFleet-Task: 01MB001WDZ2GFREYMG8AYNV0H9');
  const file = path.join(w.state, 'knowledge-pending', 's1', 'toolu_a.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  meta(w, 's1', 'a1', 'toolu_a');
  const first = run(w, 'deliver', call(w, 's1', 'a1'));
  assert.match(context(first.stdout), /note for case_1_id/);
  assert.ok(!fs.existsSync(file));
  assert.equal(run(w, 'deliver', call(w, 's1', 'a1')).stdout, '');
  const [row, ...rest] = records(w);
  assert.equal(rest.length, 0);
  assert.equal(row.result, 'attached');
  assert.equal(row.count, 1);
  assert.equal(row.ticket, '01MB001WDZ2GFREYMG8AYNV0H9');
  assert.match(row.ids[0], /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(row).includes('SECRETLESS'));
});

test('ten agents at the same moment each get their own notes', async () => {
  const w = world();
  for (let i = 0; i < 10; i++) { dispatch(w, 's1', `toolu_${i}`, `case_${i}_id`); meta(w, 's1', `a${i}`, `toolu_${i}`); }
  const out = await Promise.all(Array.from({ length: 10 }, (_, i) => new Promise((resolve) => {
    const c = spawn('node', [HOOK, 'deliver'], { env: w.env });
    let s = '';
    c.stdout.on('data', (d) => { s += d; });
    c.on('close', () => resolve(s));
    c.stdin.end(JSON.stringify(call(w, 's1', `a${i}`)));
  })));
  out.forEach((s, i) => {
    assert.deepEqual(context(s).match(/case_\d+_id/g), [`case_${i}_id`]);
  });
});

test('sessions do not read each other; no exact pairing delivers nothing', () => {
  const w = world();
  dispatch(w, 's1', 'toolu_a', 'case_1_id');
  meta(w, 's2', 'b1', 'toolu_a');
  assert.equal(run(w, 'deliver', call(w, 's2', 'b1')).stdout, '');
  assert.equal(run(w, 'deliver', call(w, 's2', 'nometa')).stdout, '');
  assert.deepEqual(records(w).map((r) => r.result), ['no_prompt', 'unmatched']);
  assert.deepEqual(pending(w, 's1'), ['toolu_a.json']);
});

test('expired text is not delivered and is swept', () => {
  const w = world();
  dispatch(w, 's1', 'toolu_old', 'case_1_id');
  const file = path.join(w.state, 'knowledge-pending', 's1', 'toolu_old.json');
  const then = new Date(Date.now() - 3 * 60 * 60 * 1000);
  fs.utimesSync(file, then, then);
  dispatch(w, 's2', 'toolu_new', 'case_2_id');
  assert.ok(!fs.existsSync(file));
});

test('a sub-agent that used no tool is recorded and its text dropped', () => {
  const w = world();
  dispatch(w, 's1', 'toolu_a', 'case_1_id');
  meta(w, 's1', 'a1', 'toolu_a');
  const r = run(w, 'close', { ...base(w, 's1'), hook_event_name: 'SubagentStop', agent_id: 'a1' });
  assert.equal(r.stdout, '');
  assert.equal(records(w)[0].result, 'no_tool_use');
  assert.deepEqual(pending(w, 's1'), []);
});

test('an engine that cannot be classified gets no fleet-only note', () => {
  const w = world();
  w.env.ANTHROPIC_BASE_URL = 'https://unlisted.example.net';
  dispatch(w, 's1', 'toolu_a', 'case_1_id');
  meta(w, 's1', 'a1', 'toolu_a', { model: 'whatever' });
  assert.equal(run(w, 'deliver', call(w, 's1', 'a1')).stdout, '');
  assert.equal(records(w)[0].result, 'filtered');
});

test('a gateway listed in the environment is still honoured through the named keys', () => {
  const w = world();
  w.env.ANTHROPIC_BASE_URL = 'http://gw.example.net:4000';
  w.env.AUTOPILOT_LOCAL_GATEWAY_HOSTS = 'gw.example.net';
  dispatch(w, 's1', 'toolu_a', 'case_1_id');
  meta(w, 's1', 'a1', 'toolu_a', { model: 'claude-sonnet-5-6' });
  assert.match(context(run(w, 'deliver', call(w, 's1', 'a1')).stdout), /note for case_1_id/);
  assert.equal(records(w)[0].audience, 'fleet');
});

test('registered on PreToolUse and SubagentStop, not as a SubagentStart member', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8')).hooks;
  const events = Object.entries(cfg).flatMap(([event, groups]) => groups
    .flatMap((g) => (g.hooks || []).filter((h) => /knowledge-start\.(js|sh)/.test(h.command || '')).map(() => event)));
  assert.deepEqual(events.sort(), ['PreToolUse', 'SubagentStop']);
  assert.ok(!require('./subagent-start-chain.js').MEMBERS.some((m) => m.stem === 'knowledge-start'));
});

test('the prefilter starts node only for a dispatch or a sub-agent with text waiting', () => {
  const w = world();
  const node = path.join(w.root, 'bin', 'node');
  const mark = path.join(w.root, 'node-ran');
  const stub = { ...w.env, PATH: `${path.join(w.root, 'stub')}:${w.env.PATH}` };
  fs.mkdirSync(path.join(w.root, 'stub'));
  fs.writeFileSync(path.join(w.root, 'stub', 'node'), `#!/bin/sh\ncat >/dev/null\ntouch '${mark}'\n`, { mode: 0o755 });
  assert.ok(!fs.existsSync(node));
  const sh = (payload) => spawnSync('sh', [PREFILTER], { input: JSON.stringify(payload), env: stub, encoding: 'utf8' });
  assert.equal(sh(call(w, 's1', 'a1')).status, 0);
  assert.ok(!fs.existsSync(mark), 'nothing waiting');
  sh({ ...base(w, 's1'), tool_name: 'Agent', tool_use_id: 'toolu_x', tool_input: { prompt: 'p' } });
  assert.ok(fs.existsSync(mark), 'a dispatch');
  fs.unlinkSync(mark);
  dispatch(w, 's1', 'toolu_a', 'case_1_id');
  sh({ ...base(w, 's1'), tool_name: 'Read' });
  assert.ok(!fs.existsSync(mark), 'main session');
  sh(call(w, 's1', 'a1'));
  assert.ok(fs.existsSync(mark));
});
