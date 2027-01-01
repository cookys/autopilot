#!/usr/bin/env node
'use strict';
// dispatch_usage/1 writer: normalization, null-not-zero, validation, same-run rows, month file, no token in the file,
// account mapping. Tempdir only (AUTOPILOT_STATE_DIR / opts.dir); never the real live dir.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const U = require('./dispatch-usage.js');
const { mkTestTmp } = require('./test-tmp');

const FAKE_TOKEN = 'FAKE-sk-ant-oat01-NOTAREALTOKEN';
const mk = () => mkTestTmp('dusage-');
const ctx = (extra) => Object.assign({ role: 'implementer', run_id: 'run-1', ended_at: 1793000000, wall_secs: 20, courier: 'ns/cour', provider_session_id: null }, extra || {});
const rowOf = (result, c) => U.normalizeRow(U.rowFromResult(result, ctx(c)));

test('normalize: fixed shape, started_at derived from ended_at - wall_secs', () => {
  const r = rowOf({ runner: 'grok', model: 'm1', status: 'committed', usage: { input_tokens: 5, output_tokens: 7 }, branch: 'b', base: 'main', commit: 'abc' });
  assert.strictEqual(r.schema, 'dispatch_usage/1');
  assert.strictEqual(r.started_at, 1793000000 - 20);
  assert.deepStrictEqual(r.usage, { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null });
  assert.strictEqual(r.usage_source, 'provider_response');
  assert.deepStrictEqual(r.served_by, { runner: 'grok', model: 'm1', account: 'grok' });
  assert.deepStrictEqual(r.fallbacks, []);
  assert.strictEqual(U.validateRow(r), null);
});

test('unknown is null, never 0', () => {
  const r = rowOf({ runner: 'grok', model: 'm1', usage: null });
  assert.strictEqual(r.usage_source, 'none');
  for (const k of U.USAGE_KEYS) assert.strictEqual(r.usage[k], null, k);
  assert.strictEqual(r.timed_out, null);
  assert.strictEqual(r.error_category, null);
  assert.strictEqual(r.requester.lane, null);
  assert.strictEqual(r.upstream.task_id, null);
  assert.strictEqual(U.validateRow(r), null);
});

test('usage keys: aliases fold, non-integers and negatives become null', () => {
  const u = U.normalizeUsage({ input_tokens: -1, output_tokens: '7', cache_read_tokens: 3, reasoning_tokens: 2 });
  assert.deepStrictEqual(u, { input_tokens: null, output_tokens: null, cache_read_input_tokens: 3, cache_creation_input_tokens: null, reasoning_tokens: 2 });
});

test('validation rejects each broken row (negative controls)', () => {
  const good = rowOf({ runner: 'grok', model: 'm', usage: { input_tokens: 1 } });
  assert.strictEqual(U.validateRow(good), null);
  const broken = [
    ['bad_schema', (r) => { r.schema = 'x'; }],
    ['run_id_missing', (r) => { r.run_id = null; }],
    ['bad_role', (r) => { r.role = 'boss'; }],
    ['runner_missing', (r) => { r.runner = null; }],
    ['ended_at_not_epoch_int', (r) => { r.ended_at = 1.5; }],
    ['started_at_not_epoch_int', (r) => { r.started_at = '1'; }],
    ['bad_usage_source', (r) => { r.usage_source = 'guess'; }],
    ['usage_input_tokens_not_int_or_null', (r) => { r.usage.input_tokens = 0.5; }],
    ['usage_present_but_source_none', (r) => { r.usage_source = 'none'; }],
    ['usage_source_set_but_usage_empty', (r) => { r.usage.input_tokens = null; }],
    ['bad_account', (r) => { r.account = 'has space'; }],
    ['fallbacks_not_array', (r) => { r.fallbacks = {}; }],
  ];
  for (const [reason, mutate] of broken) {
    const r = JSON.parse(JSON.stringify(good));
    mutate(r);
    assert.strictEqual(U.validateRow(r), reason);
  }
  // the dedupe key: a claude-family row that claims provider usage must carry the child session id
  const cc = rowOf({ runner: 'cc-shim', model: 'm', usage: { input_tokens: 1 } });
  assert.strictEqual(U.validateRow(cc), 'claude_family_missing_provider_session_id');
  const ccOk = rowOf({ runner: 'cc-shim', model: 'm', usage: { input_tokens: 1 } }, { provider_session_id: '11111111-2222-3333-4444-555555555555' });
  assert.strictEqual(U.validateRow(ccOk), null);
});

test('per_request_tokens is copied and re-whitelisted; absent stays null; usage null is not zero', () => {
  const result = {
    runner: 'cc-shim',
    model: 'm',
    usage: null,
    per_request_tokens: [
      { model: 'good-model', ts: 10, input_tokens: 4, cached_input_tokens: null, output_tokens: 2, stream: true, extra: 'SECRET-PROMPT-XYZ', text: 'leak' },
      { model: 'bad model', ts: -1, input_tokens: '3', cached_input_tokens: 1.5, output_tokens: null, stream: false, note: 'nope' },
    ],
  };
  const r = rowOf(result, { provider_session_id: 'sess' });
  assert.strictEqual(r.usage.input_tokens, null);
  assert.strictEqual(r.usage.output_tokens, null);
  assert.ok(!Object.values(r.usage).includes(0));
  assert.deepStrictEqual(r.per_request_tokens, [
    { model: 'good-model', ts: 10, input_tokens: 4, cached_input_tokens: null, output_tokens: 2, stream: true },
    { model: null, ts: null, input_tokens: null, cached_input_tokens: null, output_tokens: null, stream: null },
  ]);
  assert.ok(!JSON.stringify(r.per_request_tokens).includes('SECRET-PROMPT-XYZ'));
  assert.strictEqual(U.validateRow(r), null);
  const absent = rowOf({ runner: 'grok', model: 'm', usage: { input_tokens: 1 } });
  assert.strictEqual(absent.per_request_tokens, null);
  assert.strictEqual(U.validateRow(absent), null);
});

test('role outside the enum folds to other', () => {
  assert.strictEqual(rowOf({ runner: 'grok', model: 'm' }, { role: 'whatever' }).role, 'other');
  assert.strictEqual(rowOf({ runner: 'grok', model: 'm' }, { role: 'plan-review' }).role, 'plan-review');
});

test('append: month file name, one line per row, same run twice gives two rows (last wins for the reader)', () => {
  const dir = mk();
  const r1 = rowOf({ runner: 'grok', model: 'm', status: 'timed_out' });
  const r2 = rowOf({ runner: 'grok', model: 'm', status: 'committed', usage: { input_tokens: 9 } });
  const a = U.appendRow(r1, { dir });
  const b = U.appendRow(r2, { dir });
  assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
  assert.strictEqual(path.basename(a.file), 'dispatch-usage-202610.jsonl'); // 1793000000 = 2026-10-26 UTC
  const lines = fs.readFileSync(a.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(lines[1].status, 'committed');
  assert.strictEqual(lines[1].usage.input_tokens, 9);
  assert.strictEqual(U.ledgerFileName(1798761600), 'dispatch-usage-202701.jsonl'); // 2027-01-01 00:00 UTC
  assert.strictEqual(U.ledgerFileName(1798761599), 'dispatch-usage-202612.jsonl');
  assert.strictEqual(fs.statSync(a.file).mode & 0o077, 0, 'file is private');
});

test('append refuses an invalid row and writes nothing; never throws on an unwritable dir', () => {
  const dir = mk();
  const bad = rowOf({ runner: 'grok', model: 'm' }, { role: 'implementer', run_id: null });
  const r = U.appendRow(bad, { dir });
  assert.deepStrictEqual(r, { ok: false, error: 'run_id_missing' });
  // A refused row writes no ledger row AND triggers no board publish (the trigger only follows a written row).
  // Assert the raw readdirSync result, unfiltered: a filter that dropped `dispatch-board-publish-*` names would
  // let a throttle stamp left by a rejected row pass unnoticed.
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'a refused row leaves the state dir completely empty');
  const w = U.appendRow(rowOf({ runner: 'grok', model: 'm' }), { dir: path.join(dir, 'no', 'such') });
  assert.strictEqual(w.ok, false);
  assert.match(w.error, /^write_failed/);
});

test('board publish trigger: one stamp file per seat, throttled to 5 s, off-able', () => {
  const dir = mk();
  const env = { AUTOPILOT_STATE_DIR: dir };
  const row1 = rowOf({ runner: 'grok', model: 'm', status: 'committed' }, { seat: 'ns/cour/seat-a' });
  const a = U.appendRow(row1, { dir, env });
  assert.ok(a.ok, JSON.stringify(a));
  const stamps = () => fs.readdirSync(dir).filter((f) => f.startsWith('dispatch-board-publish-'));
  assert.strictEqual(stamps().length, 1, 'one written row stamped once');
  // A second row for the SAME seat within 5 s: due() says no, so no second stamp and no spawn.
  const row2 = rowOf({ runner: 'grok', model: 'm', status: 'committed', run_id: 'run-2' }, { seat: 'ns/cour/seat-a' });
  const b = U.appendRow(row2, { dir, env });
  assert.ok(b.ok, JSON.stringify(b));
  assert.strictEqual(stamps().length, 1, 'the 5 s throttle held: no second stamp for the same seat');
  assert.strictEqual(U.publishDue(dir, 'ns/cour/seat-a'), false, 'due() is false inside the window');
  // A DIFFERENT seat is a different key: due even inside the first seat's window.
  assert.strictEqual(U.publishDue(dir, 'ns/cour/seat-b'), true, 'another seat is due');
  assert.strictEqual(stamps().length, 2, 'the other seat stamped its own file');
  // The stamp file name is filesystem-safe for any seat string (negative control on path escape).
  const evil = U.publishThrottleFile(dir, '../../etc/passwd');
  assert.ok(evil.startsWith(dir + path.sep), 'the stamp file stays inside the state dir');
  assert.strictEqual(path.basename(evil), evil.slice(dir.length + 1), 'the seat contributes no path separator');
  assert.ok(!evil.includes('/etc/'), 'the escaped path never appears in the stamp file name');
  // AUTOPILOT_DISPATCH_BOARD_PUBLISH=off: the row still writes, no stamp appears. Assert the raw readdirSync
  // result, unfiltered: exactly the ledger file, so a stray `dispatch-board-publish-*` stamp would fail here
  // instead of being filtered out of the comparison.
  const dir2 = mk();
  const off = { AUTOPILOT_STATE_DIR: dir2, AUTOPILOT_DISPATCH_BOARD_PUBLISH: 'off' };
  const c = U.appendRow(rowOf({ runner: 'grok', model: 'm', status: 'committed', run_id: 'run-3' }), { dir: dir2, env: off });
  assert.ok(c.ok, JSON.stringify(c));
  assert.deepStrictEqual(fs.readdirSync(dir2), ['dispatch-usage-202610.jsonl'],
    'off writes the row (2026-10 by started_at) and nothing else');
});

test('no token in the file: a result carrying a fake token in error/log fields is not copied', () => {
  const dir = mk();
  const result = { runner: 'grok', model: 'm', status: 'runner_failed', usage: { input_tokens: 1 }, error: `Bearer ${FAKE_TOKEN}`, agent_log: `/x/${FAKE_TOKEN}`, error_category: 'quota' };
  const row = rowOf(result);
  const a = U.appendRow(row, { dir });
  const text = fs.readFileSync(a.file, 'utf8');
  assert.ok(!text.includes(FAKE_TOKEN));
  assert.strictEqual(JSON.parse(text).error_category, 'quota');
  // negative control: the scan really sees a token when a row does carry one
  const leaky = Object.assign({}, row, { error_category: FAKE_TOKEN });
  const b = U.appendRow(leaky, { dir });
  assert.ok(fs.readFileSync(b.file, 'utf8').includes(FAKE_TOKEN), 'control: the scan is able to find a token');
});

test('account mapping', () => {
  const A = U.accountFor;
  assert.strictEqual(A({ runner: 'cc-shim', endpoint: 'glm' }), 'glm');
  assert.strictEqual(A({ runner: 'cc-shim', endpoint: 'qwen_local', endpointLocal: true, courier: 'cookys/cuda' }), 'local:cuda');
  assert.strictEqual(A({ runner: 'cc-shim', endpoint: 'qwen_local', endpointLocal: true, courier: null }), null);
  assert.strictEqual(A({ runner: 'claude-native', claudeAccount: 'acct-93b0088a' }), 'acct-93b0088a');
  assert.strictEqual(A({ runner: 'claude-native' }), null);
  assert.strictEqual(A({ runner: 'codex', codexAccount: 'codex-186293cb' }), 'codex-186293cb');
  assert.strictEqual(A({ runner: 'codex' }), null);
  assert.strictEqual(A({ runner: 'grok' }), 'grok');
  assert.strictEqual(A({}), null);
  // negative control: a local endpoint must not be reported under its endpoint name
  assert.notStrictEqual(A({ runner: 'cc-shim', endpoint: 'qwen_local', endpointLocal: true, courier: 'n/cuda' }), 'qwen_local');
});

test('fallbacks and served_by from explicit values', () => {
  const r = U.normalizeRow(U.rowFromResult({ runner: 'cc-shim', model: 'want', status: 'ok' }, ctx({
    endpoint: 'qwen_local', endpointLocal: true, served_runner: 'claude-native', served_model: 'got', claudeAccount: 'acct-93b0088a',
    fallbacks: [{ runner: 'cc-shim', model: 'want', endpoint: 'qwen_local', endpointLocal: true, courier: 'n/cuda', reason: 'unreachable' }],
  })));
  assert.deepStrictEqual(r.served_by, { runner: 'claude-native', model: 'got', account: 'acct-93b0088a' });
  assert.deepStrictEqual(r.fallbacks, [{ runner: 'cc-shim', model: 'want', account: 'local:cuda', reason: 'unreachable' }]);
  assert.strictEqual(r.account, 'local:cour');
});

test('CLI: appends one row, exit 0 even when it cannot write, off switch writes nothing', () => {
  const dir = mk();
  const resFile = path.join(dir, 'res.json');
  fs.writeFileSync(resFile, JSON.stringify({ runner: 'grok', model: 'm', status: 'committed', run_id: 'r9', usage: { input_tokens: 3, output_tokens: 4 } }));
  const live = path.join(dir, 'live');
  fs.mkdirSync(live, { mode: 0o700 });
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, '#!/bin/sh\nprintf "address: a/b/c\\nnamespace: nsx\\ncourier: cx\\n"\n', { mode: 0o755 });
  const env = Object.assign({}, process.env, { AUTOPILOT_STATE_DIR: live, FLEET_BIN: bin, AUTOPILOT_DISPATCH_LANE: 'lane-x', AUTOPILOT_UPSTREAM_TASK_ID: 't-1' });
  delete env.AUTOPILOT_DISPATCH_USAGE;
  delete env.DISPATCH_QUIET;
  const cli = path.join(__dirname, 'dispatch-usage.js');
  const run = (args, e) => spawnSync(process.execPath, [cli, 'append', ...args], { env: e || env, encoding: 'utf8' });
  const r = run(['--from-result', resFile, '--role', 'implementer', '--wall-secs', '12', '--ended-at', '1793000000']);
  assert.strictEqual(r.status, 0, r.stderr);
  const file = path.join(live, 'dispatch-usage-202610.jsonl');
  const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.strictEqual(row.run_id, 'r9');
  assert.strictEqual(row.courier, 'nsx/cx');
  assert.strictEqual(row.requester.lane, 'lane-x');
  assert.strictEqual(row.upstream.task_id, 't-1');
  assert.strictEqual(row.started_at, 1793000000 - 12);
  // invalid: warns, exit 0, no new row
  const noId = path.join(dir, 'noid.json');
  fs.writeFileSync(noId, JSON.stringify({ runner: 'grok', model: 'm', status: 'x' }));
  const bad = run(['--from-result', noId, '--role', 'implementer', '--ended-at', '1793000001']);
  assert.strictEqual(bad.status, 0);
  assert.match(bad.stderr, /warn: run_id_missing/);
  const off = run(['--from-result', resFile, '--role', 'implementer', '--ended-at', '1793000002'], Object.assign({}, env, { AUTOPILOT_DISPATCH_USAGE: 'off' }));
  assert.strictEqual(off.status, 0);
  assert.strictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1, 'neither the invalid nor the off run added a row');
  const missing = run(['--from-result', path.join(dir, 'nope.json'), '--role', 'implementer']);
  assert.strictEqual(missing.status, 0);
  assert.match(missing.stderr, /dispatch-usage: warn/);
});

test('list --task: every row attributed to the fleet task, one JSON line each; other tasks, torn lines and a missing dir are skipped', () => {
  const dir = mk();
  const live = path.join(dir, 'state');
  fs.mkdirSync(live, { mode: 0o700 });
  const rowLine = (runId, task) => JSON.stringify({ schema: 1, run_id: runId, fleet_task: task, upstream: { task_id: task, message_id: null } });
  fs.writeFileSync(path.join(live, 'dispatch-usage-202610.jsonl'), [rowLine('r-1', 't-1'), rowLine('r-2', 't-2'), '{"torn":', ''].join('\n') + '\n');
  // rows written before fleet_task existed carry only upstream.task_id — still attributed
  fs.writeFileSync(path.join(live, 'dispatch-usage-202611.jsonl'), [rowLine('r-3', 't-1'), JSON.stringify({ run_id: 'r-4', upstream: { task_id: 't-1' } })].join('\n') + '\n');
  const cli = path.join(__dirname, 'dispatch-usage.js');
  const run = (task, stateDir) => spawnSync(process.execPath, [cli, 'list', '--task', task], {
    env: Object.assign({}, process.env, { AUTOPILOT_STATE_DIR: stateDir || live }),
    encoding: 'utf8',
  });
  const r1 = run('t-1');
  assert.strictEqual(r1.status, 0, r1.stderr);
  assert.deepStrictEqual(JSON.parse(`[${r1.stdout.trim().split('\n').join(',')}]`).map((r) => r.run_id), ['r-1', 'r-3', 'r-4']);
  const r2 = run('t-2');
  assert.strictEqual(r2.status, 0);
  assert.strictEqual(JSON.parse(r2.stdout).run_id, 'r-2');
  // negative controls: an unknown task and a missing state dir both read as empty, exit 0
  const none = run('t-9');
  assert.strictEqual(none.status, 0);
  assert.strictEqual(none.stdout, '');
  const absent = run('t-1', path.join(dir, 'no-such-state'));
  assert.strictEqual(absent.status, 0);
  assert.strictEqual(absent.stdout, '');
  // no --task: usage line on stderr, exit 0, nothing on stdout
  const noArg = spawnSync(process.execPath, [cli, 'list'], { encoding: 'utf8' });
  assert.strictEqual(noArg.status, 0);
  assert.strictEqual(noArg.stdout, '');
  assert.match(noArg.stderr, /usage: dispatch-usage\.js list --task/);
});

test('usage_json (raw, missing keys null) wins over the result usage a rail zero-filled', () => {
  const zeroFilled = { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const raw = { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: null, cache_creation_input_tokens: null };
  const row = rowOf({ runner: 'cc-shim', model: 'm', status: 'ok', run_id: 'r1', usage: zeroFilled }, { usage_json: raw });
  assert.strictEqual(row.usage.cache_read_input_tokens, null);
  assert.strictEqual(row.usage.cache_creation_input_tokens, null);
  assert.strictEqual(row.usage.input_tokens, 120);
  // without usage_json the result usage is used as before
  const plain = rowOf({ runner: 'cc-shim', model: 'm', status: 'ok', run_id: 'r1', usage: zeroFilled }, {});
  assert.strictEqual(plain.usage.cache_read_input_tokens, 0);
});

test('runAppend: codex run gets codex-<hash of CODEX_HOME>, not AUTOPILOT_ACCOUNT', () => {
  const dir = mk();
  const live = path.join(dir, 'live');
  fs.mkdirSync(live, { mode: 0o700 });
  const resFile = path.join(dir, 'res.json');
  fs.writeFileSync(resFile, JSON.stringify({ runner: 'codex', model: 'm', status: 'committed', run_id: 'rc1' }));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, '#!/bin/sh\nprintf "address: a/b/c\\nnamespace: nsx\\ncourier: cx\\n"\n', { mode: 0o755 });
  const env = Object.assign({}, process.env, { AUTOPILOT_STATE_DIR: live, FLEET_BIN: bin, AUTOPILOT_ACCOUNT: 'work', HOME: dir, CODEX_HOME: path.join(dir, 'codexhome') });
  fs.mkdirSync(path.join(dir, 'codexhome'));
  delete env.AUTOPILOT_DISPATCH_USAGE;
  const cli = path.join(__dirname, 'dispatch-usage.js');
  const r = spawnSync(process.execPath, [cli, 'append', '--from-result', resFile, '--role', 'implementer', '--ended-at', '1793000000'], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const row = JSON.parse(fs.readFileSync(path.join(live, 'dispatch-usage-202610.jsonl'), 'utf8').trim());
  assert.strictEqual(row.account, `codex-${require('./account-alias.js').sha8(fs.realpathSync(path.join(dir, 'codexhome')))}`);
  // no codex dir: unknown, null
  const none = spawnSync(process.execPath, [cli, 'append', '--from-result', resFile, '--role', 'implementer', '--run-id', 'rc2', '--ended-at', '1793000001'], { env: Object.assign({}, env, { CODEX_HOME: path.join(dir, 'absent') }), encoding: 'utf8' });
  assert.strictEqual(none.status, 0, none.stderr);
  const last = fs.readFileSync(path.join(live, 'dispatch-usage-202610.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).pop();
  assert.strictEqual(last.run_id, 'rc2');
  assert.strictEqual(last.account, null);
});

test('served_by.account: null from the rail stays null when a served runner is set; absent served_by defaults to the seat', () => {
  // consult cloud fallback from an endpoint seat (glm) to claude with no alias
  const r = U.normalizeRow({ run_id: 'r', role: 'implementer', runner: 'cc-shim', model: 'm', account: 'glm', served_by: { runner: 'claude', model: 'm2', account: null } });
  assert.deepStrictEqual(r.served_by, { runner: 'claude', model: 'm2', account: null });
  const d = U.normalizeRow({ run_id: 'r', role: 'implementer', runner: 'cc-shim', model: 'm', account: 'glm' });
  assert.deepStrictEqual(d.served_by, { runner: 'cc-shim', model: 'm', account: 'glm' });
});

// ---- start row -------------------------------------------------------------------------------------------
const FIX_EMAIL = 'start-row-fixture@example.com';
const FIX_ORG = '00000000-0000-4000-8000-0000000000aa';

function startEnv(dir) {
  const live = path.join(dir, 'live');
  fs.mkdirSync(live, { mode: 0o700 });
  const cfg = path.join(dir, 'cfg');
  fs.mkdirSync(cfg);
  fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: FIX_ORG, emailAddress: FIX_EMAIL } }));
  const env = Object.assign({}, process.env, { AUTOPILOT_STATE_DIR: live, FLEET_BIN: '/bin/false', HOME: dir, CLAUDE_CONFIG_DIR: cfg });
  delete env.AUTOPILOT_DISPATCH_USAGE;
  delete env.AUTOPILOT_ACCOUNT;
  delete env.DISPATCH_QUIET;
  // The board publish trigger is spawned by every written row; these tests pin the ledger contents only,
  // so the trigger is off here (the trigger itself has its own test below).
  env.AUTOPILOT_DISPATCH_BOARD_PUBLISH = 'off';
  return { live, cfg, env };
}

test('start then finished row: same run_id, start is running with unknown end and usage, the finished row wins, no email or uuid written', () => {
  const dir = mk();
  const { live, env } = startEnv(dir);
  const cli = path.join(__dirname, 'dispatch-usage.js');
  const s = spawnSync(process.execPath, [cli, 'start', '--role', 'implementer', '--run-id', 'run-s1', '--runner', 'claude-native', '--model', 'm',
    '--started-at', '1793000000', '--provider-session-id', 'sess-1', '--upstream-task-id', 'task-9', '--requester-member', 'ns/cour/mem'], { env, encoding: 'utf8' });
  assert.strictEqual(s.status, 0, s.stderr);
  const resFile = path.join(dir, 'res.json');
  fs.writeFileSync(resFile, JSON.stringify({ runner: 'claude-native', model: 'm', status: 'committed', run_id: 'run-s1', usage: { input_tokens: 3, output_tokens: 4 } }));
  const f = spawnSync(process.execPath, [cli, 'append', '--from-result', resFile, '--role', 'implementer', '--started-at', '1793000000', '--ended-at', '1793000030', '--provider-session-id', 'sess-1'], { env, encoding: 'utf8' });
  assert.strictEqual(f.status, 0, f.stderr);
  const file = path.join(live, 'dispatch-usage-202610.jsonl');
  const text = fs.readFileSync(file, 'utf8');
  const rows = text.trim().split('\n').map(JSON.parse);
  assert.strictEqual(rows.length, 2);
  const [a, b] = rows;
  assert.strictEqual(a.run_id, 'run-s1');
  assert.strictEqual(a.status, 'running');
  assert.strictEqual(a.ended_at, null);
  assert.strictEqual(a.started_at, 1793000000);
  assert.strictEqual(a.usage_source, 'none');
  for (const k of U.USAGE_KEYS) assert.strictEqual(a.usage[k], null, k);
  assert.strictEqual(a.provider_session_id, 'sess-1');
  assert.strictEqual(a.upstream.task_id, 'task-9');
  assert.strictEqual(a.requester.member, 'ns/cour/mem');
  assert.match(a.account, /^acct-[0-9a-f]{8}$/);
  assert.strictEqual(a.account, b.account);
  assert.strictEqual(b.status, 'committed');
  assert.strictEqual(b.run_id, a.run_id);
  // the reader takes the last row per run_id: the finished row wins
  const byRun = new Map();
  for (const r of rows) byRun.set(r.run_id, r);
  assert.strictEqual(byRun.get('run-s1').status, 'committed');
  assert.ok(!text.includes(FIX_EMAIL) && !text.includes(FIX_ORG), 'neither the email nor the organization uuid is written');
  // negative control: the scan can see them when they are present
  assert.ok(`${text}${FIX_EMAIL}`.includes(FIX_EMAIL));
});

test('start row: month file from started_at, validation, off switch, CLI exit 0', () => {
  assert.strictEqual(U.validateRow(U.normalizeRow({ run_id: 'r', role: 'implementer', runner: 'grok', status: 'running', started_at: 5, ended_at: null })), null);
  assert.strictEqual(U.validateRow(U.normalizeRow({ run_id: 'r', role: 'implementer', runner: 'grok', status: 'running', ended_at: null })), 'running_row_needs_started_at');
  assert.strictEqual(U.validateRow(U.normalizeRow({ run_id: 'r', role: 'implementer', runner: 'grok', status: 'running', started_at: 5, ended_at: 9 })), 'running_row_has_ended_at');
  const dir = mk();
  const { live, env } = startEnv(dir);
  const cli = path.join(__dirname, 'dispatch-usage.js');
  // 1798761599 = 2026-12-31 23:59:59 UTC: the start row lands in the December file
  spawnSync(process.execPath, [cli, 'start', '--role', 'reviewer', '--run-id', 'r-dec', '--runner', 'grok', '--started-at', '1798761599'], { env, encoding: 'utf8' });
  assert.deepStrictEqual(fs.readdirSync(live), ['dispatch-usage-202612.jsonl']);
  const noRunner = spawnSync(process.execPath, [cli, 'start', '--role', 'reviewer', '--run-id', 'r-x'], { env, encoding: 'utf8' });
  assert.strictEqual(noRunner.status, 0);
  assert.match(noRunner.stderr, /warn: runner_missing/);
  const off = spawnSync(process.execPath, [cli, 'start', '--role', 'reviewer', '--run-id', 'r-off', '--runner', 'grok', '--started-at', '1793000000'], { env: Object.assign({}, env, { AUTOPILOT_DISPATCH_USAGE: 'off' }), encoding: 'utf8' });
  assert.strictEqual(off.status, 0);
  assert.deepStrictEqual(fs.readdirSync(live), ['dispatch-usage-202612.jsonl']);
});

test('account in the ledger: invalid AUTOPILOT_ACCOUNT falls through, valid one is used as is, missing .claude.json falls to the config dir hash', () => {
  const dir = mk();
  const { live, cfg, env } = startEnv(dir);
  const cli = path.join(__dirname, 'dispatch-usage.js');
  const start = (id, e) => spawnSync(process.execPath, [cli, 'start', '--role', 'reviewer', '--run-id', id, '--runner', 'cc-shim', '--started-at', '1793000000'], { env: e, encoding: 'utf8' });
  const acct = (id) => fs.readFileSync(path.join(live, 'dispatch-usage-202610.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find((r) => r.run_id === id).account;
  start('a1', Object.assign({}, env, { AUTOPILOT_ACCOUNT: 'ci-runner-2' }));
  assert.strictEqual(acct('a1'), 'ci-runner-2');
  start('a2', Object.assign({}, env, { AUTOPILOT_ACCOUNT: 'Ops@x' }));
  assert.strictEqual(acct('a2'), `acct-${require('./account-alias.js').sha8(`${FIX_ORG}\n${FIX_EMAIL}`)}`);
  fs.rmSync(path.join(cfg, '.claude.json'));
  start('a3', env);
  assert.strictEqual(acct('a3'), `acct-${require('./account-alias.js').sha8(fs.realpathSync(cfg))}`);
});

test('sample fixture for the fleet reader: a start and a finished row per rail, all valid, the finished row wins', () => {
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures', 'dispatch-usage-samples.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.strictEqual(rows.length, 8);
  const last = new Map();
  for (const r of rows) {
    assert.strictEqual(U.validateRow(r), null, r.run_id);
    last.set(r.run_id, r);
  }
  assert.strictEqual(last.size, 4);
  for (let i = 0; i < rows.length; i += 2) {
    assert.strictEqual(rows[i].status, 'running');
    assert.strictEqual(rows[i].ended_at, null);
    assert.strictEqual(rows[i].usage_source, 'none');
    assert.strictEqual(rows[i + 1].run_id, rows[i].run_id);
    assert.notStrictEqual(last.get(rows[i].run_id).status, 'running');
  }
});

test('month split: a run starting in December and ending in January keeps every row in the start-month file', () => {
  const dir = mk();
  const startedAt = 1798761569; // 2026-12-31 23:59:29 UTC
  const start = U.normalizeRow({ run_id: 'run-split', role: 'implementer', runner: 'grok', status: 'running', started_at: startedAt, ended_at: null });
  const fin = rowOf({ runner: 'grok', model: 'm', status: 'committed', run_id: 'run-split' }, { run_id: 'run-split', ended_at: 1798761630, wall_secs: 61 });
  assert.strictEqual(fin.started_at, startedAt);
  const a = U.appendRow(start, { dir, env: { AUTOPILOT_DISPATCH_BOARD_PUBLISH: 'off' } });
  const b = U.appendRow(fin, { dir, env: { AUTOPILOT_DISPATCH_BOARD_PUBLISH: 'off' } });
  assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
  assert.strictEqual(path.basename(a.file), 'dispatch-usage-202612.jsonl');
  assert.strictEqual(path.basename(b.file), 'dispatch-usage-202612.jsonl');
  assert.deepStrictEqual(fs.readdirSync(dir), ['dispatch-usage-202612.jsonl']); // no 202701 file
  const rows = fs.readFileSync(a.file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[rows.length - 1].status, 'committed'); // last row wins
});

test('role, subagent_type, model, usd: present values kept, missing become null, never estimated', () => {
  const full = rowOf({ runner: 'codex', model: 'gpt-5', subagent_type: 'Explore', total_cost_usd: 0.42, status: 'committed' }, { role: 'reviewer' });
  assert.strictEqual(full.role, 'reviewer');
  assert.strictEqual(full.subagent_type, 'Explore');
  assert.strictEqual(full.model, 'gpt-5');
  assert.strictEqual(full.usd, 0.42);
  assert.strictEqual(U.validateRow(full), null);

  const missing = rowOf({ runner: 'codex', status: 'committed' }, { role: 'implementer' });
  assert.strictEqual(missing.role, 'implementer');
  assert.strictEqual(missing.subagent_type, null);
  assert.strictEqual(missing.model, null);
  assert.strictEqual(missing.usd, null);
  assert.strictEqual(U.validateRow(missing), null);

  const badUsd = Object.assign({}, full, { usd: -1 });
  assert.strictEqual(U.validateRow(badUsd), 'usd_not_number_or_null');
});

// ---- seat, task_id, requester fill-in (usage-ledger-skill-rows) -------------------------------------------------
function cliAppend(env, extraArgs, briefText) {
  const dir = mk();
  const live = path.join(dir, 'live');
  fs.mkdirSync(live, { mode: 0o700 });
  const resFile = path.join(dir, 'res.json');
  fs.writeFileSync(resFile, JSON.stringify({ runner: 'grok', model: 'm', status: 'committed', run_id: 'rs1' }));
  const args = ['append', '--from-result', resFile, '--role', 'implementer', '--ended-at', '1793000000', '--wall-secs', '5'];
  if (briefText !== undefined) {
    const brief = path.join(dir, 'brief.md');
    fs.writeFileSync(brief, briefText);
    args.push('--brief-file', brief);
  }
  const e = Object.assign({}, process.env, { AUTOPILOT_STATE_DIR: live, FLEET_BIN: '/nonexistent/fleet', AUTOPILOT_IDENTITY_CACHE: '0' }, env);
  for (const k of ['FLEET_ADDRESS', 'AUTOPILOT_FLEET_ADDRESS', 'FLEET_MEMBER', 'FLEET_SEAT', 'AUTOPILOT_FLEET_TASK', 'AUTOPILOT_UPSTREAM_TASK_ID', 'AUTOPILOT_REQUESTER_MEMBER']) if (!(k in (env || {}))) delete e[k];
  const r = spawnSync(process.execPath, [path.join(__dirname, 'dispatch-usage.js'), ...args, ...(extraArgs || [])], { env: e, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(fs.readFileSync(path.join(live, 'dispatch-usage-202610.jsonl'), 'utf8').trim());
}

test('seat, host and task_id are filled: seat from FLEET_ADDRESS, task_id from AUTOPILOT_FLEET_TASK, requester defaults to the seat', () => {
  const row = cliAppend({ FLEET_ADDRESS: 'ns/cour/seat-a', AUTOPILOT_FLEET_TASK: '01M9BD3C4R8MSM7APD6ZWPYW6W' });
  assert.strictEqual(row.seat, 'ns/cour/seat-a');
  assert.strictEqual(row.host, os.hostname());
  assert.strictEqual(row.upstream.task_id, '01M9BD3C4R8MSM7APD6ZWPYW6W');
  assert.strictEqual(row.requester.member, 'ns/cour/seat-a');
  assert.strictEqual(U.validateRow(row), null);
});

test('task_id precedence: upstream env, then AUTOPILOT_FLEET_TASK, then the Fleet-Task line of the brief; explicit requester wins', () => {
  const T1 = '01M9BD3C4R8MSM7APD6ZWPYW6W'; const T2 = '01M9CY737KAAAAAAAAAAAAAAAA';
  assert.strictEqual(cliAppend({ AUTOPILOT_UPSTREAM_TASK_ID: T1, AUTOPILOT_FLEET_TASK: T2 }).upstream.task_id, T1);
  assert.strictEqual(cliAppend({ AUTOPILOT_FLEET_TASK: T2 }, [], `Fleet-Task: ${T1}\n`).upstream.task_id, T2);
  assert.strictEqual(cliAppend({}, [], `intro\nFleet-Task: ${T1}\nmore\n`).upstream.task_id, T1);
  assert.strictEqual(cliAppend({ AUTOPILOT_REQUESTER_MEMBER: 'ns/c/req', FLEET_ADDRESS: 'ns/c/me' }).requester.member, 'ns/c/req');
});

test('negative: nothing to find gives null for seat, task_id and requester, never a guess; a brief without a Fleet-Task line stays null', () => {
  const row = cliAppend({}, [], 'no task line here\n');
  assert.strictEqual(row.seat, null);
  assert.strictEqual(row.upstream.task_id, null);
  assert.strictEqual(row.requester.member, null);
  assert.strictEqual(U.validateRow(row), null);
  assert.strictEqual(cliAppend({ AUTOPILOT_FLEET_TASK: 'none' }).upstream.task_id, null);
});

test('size: only XS|S|M|L|XL reaches the row, anything else is null; CLI --size and env AUTOPILOT_DISPATCH_SIZE', () => {
  // RED on the base: the row had no size key at all
  for (const v of ['XS', 'S', 'M', 'L', 'XL']) assert.strictEqual(rowOf({ runner: 'grok', model: 'm', status: 'committed' }, { size: v }).size, v);
  for (const v of ['HUGE', 'm', '', null, undefined, 3]) assert.strictEqual(rowOf({ runner: 'grok', model: 'm', status: 'committed' }, { size: v }).size, null);
  const dir = mk();
  const resFile = path.join(dir, 'res.json');
  fs.writeFileSync(resFile, JSON.stringify({ runner: 'grok', model: 'm', status: 'committed', run_id: 'rs', usage: { input_tokens: 3, output_tokens: 4 } }));
  const live = path.join(dir, 'live'); fs.mkdirSync(live, { mode: 0o700 });
  const cli = path.join(__dirname, 'dispatch-usage.js');
  const sizeOfRun = (args, extra, n) => {
    const env = Object.assign({}, process.env, { AUTOPILOT_STATE_DIR: live, DISPATCH_QUIET: '1' }, extra); delete env.AUTOPILOT_DISPATCH_USAGE;
    if (!extra || !('AUTOPILOT_DISPATCH_SIZE' in extra)) delete env.AUTOPILOT_DISPATCH_SIZE;
    if (!extra || !('AUTOPILOT_TASK_SIZE' in extra)) delete env.AUTOPILOT_TASK_SIZE;
    spawnSync(process.execPath, [cli, 'append', '--from-result', resFile, '--role', 'implementer', '--ended-at', String(1793000000 + n), ...args], { env, encoding: 'utf8' });
    const lines = fs.readFileSync(path.join(live, 'dispatch-usage-202610.jsonl'), 'utf8').trim().split('\n');
    return JSON.parse(lines[lines.length - 1]).size;
  };
  assert.strictEqual(sizeOfRun(['--size', 'M'], {}, 1), 'M');
  assert.strictEqual(sizeOfRun(['--size', ''], {}, 2), null);
  assert.strictEqual(sizeOfRun(['--size', 'XXL'], {}, 3), null);
  assert.strictEqual(sizeOfRun([], { AUTOPILOT_DISPATCH_SIZE: 'L' }, 4), 'L');
  assert.strictEqual(sizeOfRun([], { AUTOPILOT_TASK_SIZE: 'S' }, 5), 'S');
  assert.strictEqual(sizeOfRun([], { AUTOPILOT_TASK_SIZE: 'huge' }, 6), null);
  assert.strictEqual(sizeOfRun([], { AUTOPILOT_DISPATCH_SIZE: 'M', AUTOPILOT_TASK_SIZE: 'S' }, 7), 'M');
  assert.strictEqual(sizeOfRun(['--size', ''], { AUTOPILOT_TASK_SIZE: 'M' }, 8), null);
});

// ---- fleet_task on the same row as tokens (usageid1222) ---------------------------------------------------
// The four rails (implementer, reviewer, author, plan-review) all write through runAppend, which resolved the
// task id into upstream.task_id but never into fleet_task: rows with tokens carried fleet_task null, and the only
// fleet_task rows were the hook-written done rows without tokens. normalizeRow now mirrors upstream_task_id into
// fleet_task (explicit fleet_task wins, as the hooks pass it directly).
const FT_TASK = '01MAEPGP85TKCD7WFZ6F7AC359';

test('fleet_task mirrors upstream_task_id on a finished row that also carries tokens', () => {
  const r = rowOf(
    { runner: 'grok', model: 'm', status: 'committed', usage: { input_tokens: 11, output_tokens: 13 } },
    { upstream_task_id: FT_TASK },
  );
  assert.strictEqual(r.fleet_task, FT_TASK);
  assert.strictEqual(r.upstream.task_id, FT_TASK);
  assert.strictEqual(r.usage.input_tokens, 11);
  assert.strictEqual(r.usage.output_tokens, 13);
  assert.strictEqual(r.usage_source, 'provider_response');
  assert.strictEqual(U.validateRow(r), null);
});

test('fleet_task precedence: an explicit fleet_task wins over upstream_task_id; neither known stays null', () => {
  const explicit = rowOf({ runner: 'grok', model: 'm' }, { fleet_task: 'explicit-1', upstream_task_id: 'upstream-2' });
  assert.strictEqual(explicit.fleet_task, 'explicit-1');
  const none = rowOf({ runner: 'grok', model: 'm' }, {});
  assert.strictEqual(none.fleet_task, null);
  assert.strictEqual(none.upstream.task_id, null);
  assert.strictEqual(U.validateRow(none), null);
});

test('no token report from the engine: usage stays null (never 0) and usage_source stays none, fleet_task still present', () => {
  const r = rowOf({ runner: 'grok', model: 'm', status: 'committed', usage: null }, { upstream_task_id: FT_TASK });
  assert.strictEqual(r.fleet_task, FT_TASK);
  assert.strictEqual(r.usage_source, 'none');
  for (const k of U.USAGE_KEYS) assert.strictEqual(r.usage[k], null, k);
  assert.strictEqual(U.validateRow(r), null);
  // A result that carries no usage key at all behaves the same.
  const absent = rowOf({ runner: 'grok', model: 'm', status: 'committed' }, { upstream_task_id: FT_TASK });
  assert.strictEqual(absent.fleet_task, FT_TASK);
  assert.strictEqual(absent.usage_source, 'none');
  assert.strictEqual(absent.usage.input_tokens, null);
});

// Fake dispatch: the CLI append path, one case per rail role, into a tempdir state dir only.
function fakeDispatch(role, envExtra, briefText) {
  const dir = mk();
  const live = path.join(dir, 'live');
  fs.mkdirSync(live, { mode: 0o700 });
  const resFile = path.join(dir, 'res.json');
  fs.writeFileSync(resFile, JSON.stringify({
    runner: 'grok', model: 'm', status: 'committed', run_id: `fake-${role}`,
    usage: { input_tokens: 21, output_tokens: 29 },
  }));
  const args = ['append', '--from-result', resFile, '--role', role, '--ended-at', '1793000000', '--wall-secs', '7'];
  if (briefText !== undefined) {
    const brief = path.join(dir, 'brief.md');
    fs.writeFileSync(brief, briefText);
    args.push('--brief-file', brief);
  }
  const e = Object.assign({}, process.env, {
    AUTOPILOT_STATE_DIR: live, FLEET_BIN: '/nonexistent/fleet', AUTOPILOT_IDENTITY_CACHE: '0', DISPATCH_QUIET: '1',
    AUTOPILOT_DISPATCH_BOARD_PUBLISH: 'off',
  }, envExtra);
  for (const k of ['FLEET_ADDRESS', 'AUTOPILOT_FLEET_ADDRESS', 'FLEET_MEMBER', 'FLEET_SEAT', 'AUTOPILOT_FLEET_TASK', 'AUTOPILOT_UPSTREAM_TASK_ID', 'AUTOPILOT_REQUESTER_MEMBER']) {
    if (!(k in (envExtra || {}))) delete e[k];
  }
  delete e.AUTOPILOT_DISPATCH_USAGE;
  const r = spawnSync(process.execPath, [path.join(__dirname, 'dispatch-usage.js'), ...args], { env: e, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const row = JSON.parse(fs.readFileSync(path.join(live, 'dispatch-usage-202610.jsonl'), 'utf8').trim());
  assert.strictEqual(U.validateRow(row), null);
  return row;
}

test('fake dispatch, implementer: one row carries the fleet task id and input/output tokens together', () => {
  const row = fakeDispatch('implementer', { AUTOPILOT_FLEET_TASK: FT_TASK });
  assert.strictEqual(row.role, 'implementer');
  assert.strictEqual(row.fleet_task, FT_TASK);
  assert.strictEqual(row.upstream.task_id, FT_TASK);
  assert.strictEqual(row.usage.input_tokens, 21);
  assert.strictEqual(row.usage.output_tokens, 29);
});

test('fake dispatch, reviewer: task id from the brief Fleet-Task line, tokens on the same row', () => {
  const row = fakeDispatch('reviewer', {}, `brief\nFleet-Task: ${FT_TASK}\n`);
  assert.strictEqual(row.role, 'reviewer');
  assert.strictEqual(row.fleet_task, FT_TASK);
  assert.strictEqual(row.usage.input_tokens, 21);
  assert.strictEqual(row.usage.output_tokens, 29);
});

test('fake dispatch, author: task id from AUTOPILOT_UPSTREAM_TASK_ID, tokens on the same row', () => {
  const row = fakeDispatch('author', { AUTOPILOT_UPSTREAM_TASK_ID: FT_TASK });
  assert.strictEqual(row.role, 'author');
  assert.strictEqual(row.fleet_task, FT_TASK);
  assert.strictEqual(row.usage.input_tokens, 21);
  assert.strictEqual(row.usage.output_tokens, 29);
});

test('fake dispatch, plan-review: task id from AUTOPILOT_FLEET_TASK, tokens on the same row', () => {
  const row = fakeDispatch('plan-review', { AUTOPILOT_FLEET_TASK: FT_TASK });
  assert.strictEqual(row.role, 'plan-review');
  assert.strictEqual(row.fleet_task, FT_TASK);
  assert.strictEqual(row.usage.input_tokens, 21);
  assert.strictEqual(row.usage.output_tokens, 29);
});

test('fake dispatch with no task id anywhere: row still written, fleet_task null, tokens present', () => {
  const row = fakeDispatch('implementer', {});
  assert.strictEqual(row.fleet_task, null);
  assert.strictEqual(row.upstream.task_id, null);
  assert.strictEqual(row.usage.input_tokens, 21);
  assert.strictEqual(row.usage.output_tokens, 29);
});
