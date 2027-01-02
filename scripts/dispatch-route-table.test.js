'use strict';
// dispatch-route-table.test.js — the dispatch entry reads the hub engine-reroute table
// (scripts/lib/route-table.js): an override/default table engine goes first, a missing or
// expired table keeps today's chain and order, --engine and the Engine-Reason line decide
// who leads when both exist, a stopped engine is never dispatched, and the result JSON
// carries model_source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');
const rt = require('./lib/route-table');
// The entry keeps its log directories under TMPDIR; give it one that goes away with this file.
process.env.TMPDIR = mkTestTmp('dispatch-route-table-tmp-');
const entry = path.join(__dirname, 'dispatch.js');
const id = '01MAZ2KH0M8PA7RWEECFH80R8E';
const NOW = Date.now();
const CLOUD = { runner: 'codex', model: 'gpt-5.2-codex', class: 'cloud' };
// Rail that records each engine it is called with and answers with the next queued status.
const RAIL = `#!/bin/bash
echo "$*" >> "$CALLS"
n=$(wc -l < "$CALLS")
status=$(sed -n "\${n}p" "$STATUSES")
printf '{"status":"%s","error":"test reason","tip_verify":{"status":"pass"}}\\n' "$status"
`;
const overrideRow = (engines, { rid = 'r1', from = NOW - 3600e3, until = NOW + 3600e3, at = NOW, reason = 'hub 要換' } = {}) =>
  ({ id: rid, role: 'impl-S', seats: ['*'], engines, reason, from, until, at });
const table = (defaults = {}, overrides = []) => ({ schema: 'route.v1', defaults, overrides });

function fixture(t, statuses = ['committed']) {
  const root = mkTestTmp('dispatch-route-table-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const p = spawnSync('git', args, { cwd: root, encoding: 'utf8' }); assert.equal(p.status, 0, p.stderr); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 't@e.test');
  fs.writeFileSync(path.join(root, 'file.txt'), 'test\n'); git('add', 'file.txt'); git('commit', '-qm', 'initial');
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, '修改 file.txt\n## Acceptance\n```bash\ntrue\n```\n');
  const rail = path.join(root, 'rail.sh');
  fs.writeFileSync(rail, RAIL);
  const review = path.join(root, 'review.sh');
  fs.writeFileSync(review, '#!/bin/bash\nexit 0\n');
  fs.writeFileSync(path.join(root, 'statuses'), statuses.join('\n') + '\n');
  // Pin the base chain (engine_by_size.S) through a seat override so the test does not depend
  // on the built-in routing table: the first plain-chain engine is qwen4-a3b.
  const cfgDir = path.join(root, '.autopilot', 'dispatch-config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'autopilot-test.json'), JSON.stringify({ items: { 'engine_by_size.S': { value: ['qwen4-a3b'], until: new Date(NOW + 3600e3).toISOString() } } }));
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), AUTOPILOT_FLEET_ADDRESS: 'autopilot-test', DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_REVIEW: review, DISPATCH_ENTRY_PROBE: 'off', DISPATCH_ENTRY_IDLE_MS: '200', DISPATCH_ENTRY_POLL_MS: '50', CALLS: path.join(root, 'calls'), STATUSES: path.join(root, 'statuses') };
  const tableFile = path.join(env.XDG_STATE_HOME, 'fleet', 'route-table.json');
  const writeTable = (obj) => { fs.mkdirSync(path.dirname(tableFile), { recursive: true }); fs.writeFileSync(tableFile, JSON.stringify(obj)); };
  const run = (args = [], briefText) => {
    if (briefText !== undefined) fs.writeFileSync(brief, briefText);
    return spawnSync(process.execPath, [entry, id, brief, 'S', '--repo', root, '--base', 'HEAD', ...args], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
  };
  const result = (r) => { assert.equal(r.status, 0, `dispatch rc=${r.status}\n${r.stdout}\n${r.stderr}`); return JSON.parse(r.stdout.trim().split('\n').at(-1)); };
  return { root, env, writeTable, run, result };
}

test('override: the table engine goes first', t => {
  const f = fixture(t);
  f.writeTable(table({}, [overrideRow([CLOUD])]));
  const r = f.run();
  const s = f.result(r);
  assert.equal(s.attempts[0].engine, 'codex:gpt-5.2-codex');
  assert.equal(s.model_source, rt.describe(rt.lookup('impl-S', { env: f.env })));
  assert.match(r.stdout, /模型來源=表（暫時改派 r1，到 \S+，hub 要換）/);
  assert.ok(!r.stderr.includes('模型來源'), 'fallback-style note must not reach stderr');
});

test('default: the table engine goes first', t => {
  const f = fixture(t);
  f.writeTable(table({ 'impl-S': [CLOUD] }));
  const r = f.run();
  const s = f.result(r);
  assert.equal(s.attempts[0].engine, 'codex:gpt-5.2-codex');
  assert.equal(s.model_source, '模型來源=表（預設）');
  assert.match(r.stdout, /模型來源=表（預設）/);
});

test('no table file: order unchanged, fallback note on stderr', t => {
  const f = fixture(t);
  const r = f.run();
  const s = f.result(r);
  assert.equal(s.attempts[0].engine, 'qwen4-a3b');
  assert.equal('model_source' in s, false);
  assert.match(r.stderr, /模型來源=備援（讀不到）/);
  assert.ok(!r.stdout.trim().split('\n').some(l => l.startsWith('模型來源')), 'the note is stderr-only on fallback');
});

test('empty table: same order as no file', t => {
  const f = fixture(t);
  f.writeTable(table());
  const s = f.result(f.run());
  assert.equal(s.attempts[0].engine, 'qwen4-a3b');
  assert.equal('model_source' in s, false);
});

test('expired override: back to the current order', t => {
  const f = fixture(t);
  f.writeTable(table({}, [overrideRow([CLOUD], { from: NOW - 7200e3, until: NOW - 3600e3, at: NOW - 7200e3 })]));
  const r = f.run();
  const s = f.result(r);
  assert.equal(s.attempts[0].engine, 'qwen4-a3b');
  assert.equal('model_source' in s, false);
  assert.ok(!/已過期|模型來源/.test(r.stdout + r.stderr), 'an expired override prints no route line on either stream');
});

test('--engine without Engine-Reason: the table still goes first', t => {
  const f = fixture(t, ['engine_unavailable', 'committed']);
  f.writeTable(table({}, [overrideRow([CLOUD])]));
  const s = f.result(f.run(['--engine', 'codex:gpt-6.1-terra']));
  assert.deepEqual(s.attempts.map(a => a.engine), ['codex:gpt-5.2-codex', 'codex:gpt-6.1-terra']);
});

test('--engine with Engine-Reason: --engine goes first, override is printed', t => {
  const f = fixture(t, ['engine_unavailable', 'committed']);
  f.writeTable(table({}, [overrideRow([CLOUD])]));
  const r = f.run(['--engine', 'codex:gpt-6.1-terra'], '修改 file.txt\nEngine-Reason: 單太難要大車\n## Acceptance\n```bash\ntrue\n```\n');
  const s = f.result(r);
  assert.deepEqual(s.attempts.map(a => a.engine), ['codex:gpt-6.1-terra', 'codex:gpt-5.2-codex']);
  assert.match(r.stdout, /改派被 --engine 蓋過：Engine-Reason: 單太難要大車/);
});

test('a stopped engine (kimi) is never dispatched', t => {
  const f = fixture(t);
  f.writeTable(table({}, [overrideRow([{ runner: 'kimi', model: 'kimi-x', class: 'cloud' }])]));
  const r = f.run();
  const s = f.result(r);
  assert.equal(s.attempts[0].engine, 'qwen4-a3b');
  assert.ok(s.attempts.every(a => !/kimi/.test(a.engine)), s.attempts.map(a => a.engine).join());
  // lookup reports the stopped table as fallback with no engines, so no model_source field.
  assert.equal('model_source' in s, false);
  assert.match(r.stderr, /改派全被擋/);
});

test('an unresolvable table engine is skipped with a warning, the run continues', t => {
  const f = fixture(t);
  f.writeTable(table({ 'impl-S': [{ runner: 'local', model: 'nope-z', class: 'local' }] }));
  const r = f.run();
  const s = f.result(r);
  assert.match(r.stdout, /警告：改派引擎 local:nope-z 跳過：/);
  assert.equal(s.attempts[0].engine, 'qwen4-a3b');
  assert.equal(s.model_source, '模型來源=備援（改派引擎沒用上：實際 qwen4-a3b）');
});

test('the table may name claude-native:<model>', t => {
  const f = fixture(t);
  f.writeTable(table({}, [overrideRow([{ runner: 'claude-native', model: 'opus', class: 'cloud' }])]));
  const s = f.result(f.run());
  assert.equal(s.attempts[0].engine, 'claude-native:opus');
  assert.equal(s.model_source, rt.describe(rt.lookup('impl-S', { env: f.env })));
});

test('the same engine under a chain name still counts as the table choice', t => {
  const f = fixture(t);
  f.writeTable(table({ 'impl-S': [{ runner: 'local', model: 'qwen4-a3b', class: 'local' }] }));
  const s = f.result(f.run());
  assert.equal(s.model_source, '模型來源=表（預設）');
});
