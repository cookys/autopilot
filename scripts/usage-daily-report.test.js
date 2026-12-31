#!/usr/bin/env node
'use strict';
// usage-daily-report.js: counts, zero-use list, hook blocks/retries, engine success/failure, "無資料" honesty.
// Sandbox HOME + throwaway state dir; a negative control runs the same assertions against a deliberately broken copy.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const CLI = path.join(__dirname, 'usage-daily-report.js');
const mk = () => mkTestTmp('usagedaily-');
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const hAgo = (h) => NOW - h * 3600000;
const iso = (h) => new Date(hAgo(h)).toISOString();
const sec = (h) => Math.floor(hAgo(h) / 1000);
const skillRow = (seat, skill, h, extra) => Object.assign({ schema: 'skill_usage/1', ts: iso(h), seat, host: 'h', skill, session_id: 's', task_id: null }, extra || {});
const dispRow = (runId, seat, runner, model, h, status, extra) => Object.assign({ schema: 'dispatch_usage/1', run_id: runId, started_at: sec(h), ended_at: sec(h) + 5, status, seat, host: 'h', requester: { member: null }, runner, model, served_by: { runner, model, account: null } }, extra || {});
const hook = (hookName, h, extra) => Object.assign({ hook: hookName, rule: 'r', decision: 'block', tool: 'Bash', session: 'sess1', digest: { sha16: 'aaaa', len: 1 }, at: iso(h) }, extra || {});
const write = (dir, name, rows) => fs.writeFileSync(path.join(dir, name), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

function fixture() {
  const skills = mk();
  for (const n of ['dev-flow', 'debug', 'reviewer', 'idle-skill', 'lonely']) {
    fs.mkdirSync(path.join(skills, n));
    fs.writeFileSync(path.join(skills, n, 'SKILL.md'), 'x'.repeat(n === 'dev-flow' ? 4000 : 400));
  }
  const local = mk(); const remote = mk();
  write(local, 'skill-usage-2026-12.jsonl', [
    skillRow('ns/c/a', 'autopilot:dev-flow', 2), skillRow('ns/c/a', 'dev-flow', 30), skillRow('ns/c/b', 'debug', 3),
    skillRow(null, 'debug', 50, { host: 'hostX' }),
  ]);
  write(local, 'dispatch-usage-202612.jsonl', [
    dispRow('r1', 'ns/c/a', 'grok', 'g4', 2, 'committed'),
    dispRow('r2', 'ns/c/a', 'grok', 'g4', 3, 'verify_failed'),
    dispRow('r3', 'ns/c/b', 'codex', 'c1', 4, 'reviewed', { subagent_type: 'reviewer' }),
    dispRow('r4', 'ns/c/b', 'codex', 'c1', 1, 'running', { ended_at: null }),
  ]);
  write(local, 'hook-log.jsonl', [hook('gate-a', 5), hook('gate-a', 5.05), hook('gate-b', 6, { digest: { sha16: 'bbbb', len: 1 } }), hook('gate-a', 7, { decision: 'allow' })]);
  write(remote, 'host2-bundle.jsonl', [skillRow('ns/d/z', 'dev-flow', 4), dispRow('r5', 'ns/d/z', 'codex', 'c1', 5, 'no_op')]);
  return { skills, local, remote };
}

function runOn(script, args, extraEnv) {
  const home = mk(); // sandbox HOME
  return spawnSync('timeout', ['60', process.execPath, script, ...args], { encoding: 'utf8', env: Object.assign({}, process.env, { HOME: home, AUTOPILOT_STATE_DIR: mk(), USAGE_REPORT_NOW: String(NOW) }, extraEnv || {}) });
}

function assertReport(script) {
  const f = fixture();
  const r = runOn(script, ['--dir', f.local, '--dir', f.remote, '--skills-dir', f.skills, '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  const w24 = j.windows['24h']; const w7 = j.windows['7d'];
  const calls = (w) => Object.fromEntries(w.skill_calls.map((c) => [`${c.seat}|${c.skill}`, c.count]));
  // Skill rows (prefix stripped) plus the Agent subagent_type row count as a call of that skill, across two hosts.
  assert.deepStrictEqual(calls(w24), { 'ns/c/a|dev-flow': 1, 'ns/c/b|debug': 1, 'ns/c/b|reviewer': 1, 'ns/d/z|dev-flow': 1 });
  assert.strictEqual(calls(w7)['ns/c/a|dev-flow'], 2);
  assert.strictEqual(calls(w7)['host:hostX|debug'], 1);
  // Zero use: only skills never seen in any row.
  assert.deepStrictEqual(j.never_called, ['idle-skill', 'lonely']);
  // Hook blocks: allow rows are not blocks; same session+tool+digest within 10 min is one retry.
  assert.deepStrictEqual(w24.hook_blocks.by_hook, { 'gate-a': 2, 'gate-b': 1 });
  assert.strictEqual(w24.hook_blocks.retries, 1);
  // Load tokens estimate: size/4 * calls (dev-flow 4000/4 = 1000).
  const tok = Object.fromEntries(w24.load_tokens_by_seat.map((x) => [x.seat, x.est_load_tokens]));
  assert.strictEqual(tok['ns/c/a'], 1000);
  assert.strictEqual(tok['ns/d/z'], 1000);
  assert.strictEqual(tok['ns/c/b'], 100 + 100);
  // Engine success/failure; running run is not counted.
  const eng = Object.fromEntries(w24.dispatch_by_engine.map((e) => [e.engine, [e.success, e.failure]]));
  assert.deepStrictEqual(eng, { 'grok/g4': [1, 1], 'codex/c1': [1, 1] });
  assert.strictEqual(w24.dispatch_running, 1);
  return r;
}

test('report counts across seats and hosts, zero-use, hook blocks, tokens, engines', () => {
  assertReport(CLI);
});

test('plain text: three fixed top lines, 無資料 stated for the outcome section and missing hook fields', () => {
  const f = fixture();
  const r = runOn(CLI, ['--dir', f.local, '--dir', f.remote, '--skills-dir', f.skills]);
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.match(lines[0], /^1\. 最常被擋.*gate-a x2/);
  assert.match(lines[1], /^2\. 零使用 skill.*2\/5 idle-skill, lonely/);
  assert.match(lines[2], /^3\. 最貴的三個.*dev-flow ~/);
  assert.match(r.stdout, /Agent 子代理/);
  assert.match(r.stdout, /entry\t\(none\)\tdone 0\tfailed 0\trunning 0\tfleet_task 0/);
  assert.match(r.stdout, /估計/);
});

test('missing fields: empty state gives 無資料 everywhere and exits 0; hook rows without session/digest give no retry figure', () => {
  const empty = mk(); const skills = mk();
  const r = runOn(CLI, ['--dir', empty, '--skills-dir', skills]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^1\. 最常被擋\(7天,hook\): 無資料/);
  assert.match(r.stdout, /^3\. 最貴的三個.*無資料/m);
  const d = mk();
  write(d, 'hook-log.jsonl', [{ hook: 'g', decision: 'block', at: iso(1) }]);
  const r2 = runOn(CLI, ['--dir', d, '--skills-dir', skills]);
  assert.match(r2.stdout, /重試 無資料/);
});

test('same run_id: the last row supplies status and ended_at', () => {
  const dir = mk(); const skills = mk();
  const start = dispRow('same', 'ns/c/a', 'claude-native', 'haiku', 1, 'running', { ended_at: null, subagent_type: 'Explore', entry: 'bare-subagent:Explore', fleet_task: null });
  const end = dispRow('same', 'ns/c/a', 'claude-native', 'haiku', 1, 'done', { subagent_type: 'Explore', entry: 'bare-subagent:Explore', fleet_task: '01M9J9DD2JRV2SR6NNF9FNSJ6N', ended_at: sec(1) + 9 });
  write(dir, 'dispatch-usage-202612.jsonl', [start, end]);
  const r = runOn(CLI, ['--dir', dir, '--skills-dir', skills, '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const w = JSON.parse(r.stdout).windows['24h'];
  assert.strictEqual(w.dispatch_running, 0);
  assert.deepStrictEqual(w.agent.status, { done: 1, failed: 0, running: 0 });
  assert.strictEqual(w.agent.fleet_task, 1);
  assert.strictEqual(w.agent.by_entry[0].entry, 'bare-subagent:Explore');
});

test('bad argument exits 2', () => {
  assert.strictEqual(runOn(CLI, ['--nope']).status, 2);
});

test('negative control: broken counting rules turn the same assertions red', () => {
  const mutations = [
    ['skill-call count doubled', "inc(perSeat, `${c.seat}\\u0001${c.skill}`);", "inc(perSeat, `${c.seat}\\u0001${c.skill}`, 2);"],
    ['agent subagent_type rows not counted', "if (!st) continue;", "continue;"],
    ['allow rows counted as blocks', "if (r.decision === 'block') {", "if (r.decision) {"],
    ['failure counted as success', "if (SUCCESS.has(r.status)) e.success += 1; else e.failure += 1;", "e.success += 1;"],
  ];
  const src = fs.readFileSync(CLI, 'utf8');
  const dir = mk();
  for (const [name, from, to] of mutations) {
    assert.ok(src.includes(from), `mutation anchor missing: ${name}`);
    const body = src.replace(from, to).replace(/require\('\.\/(lib\/state-dir|usage-count)'\)/g, (m, p) => `require(${JSON.stringify(path.join(__dirname, p))})`);
    const mutant = path.join(dir, 'mutant.js');
    fs.writeFileSync(mutant, body);
    assert.throws(() => assertReport(mutant), `mutation not caught: ${name}`);
  }
});
