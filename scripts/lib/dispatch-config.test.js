'use strict';
require('./test-tmp').isolateTmp('dc-');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const dc = require('./dispatch-config');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-'));
const env = { ...process.env, AUTOPILOT_HOME: tmp, AUTOPILOT_FLEET_ADDRESS: 'seat-a', HOME: tmp };
const pool = { version: 17, dispatch_defaults: { engine_by_size: { S: ['qwen4-a3b', 'glimmer-1.5'] }, engine_by_repo: { autopilot: { S: ['glimmer-1.5', 'qwen4-a3b'] } }, max_attempts: 3 } };
const builtin = { S: ['qwen4-a3b'] };
// default (no override)
assert.equal(dc.effectiveItem('engine_by_size.S', { seat: 'seat-a', env, poolDoc: pool }).source, 'default');
assert.deepEqual(dc.orderForSize({ seat: 'seat-a', repo: 'autopilot', size: 'S', env, poolDoc: pool, builtinMap: builtin }).order, ['glimmer-1.5', 'qwen4-a3b']);
// override wins for seat-a only
fs.mkdirSync(path.join(tmp, 'dispatch-config'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'dispatch-config', 'seat-a.json'), JSON.stringify({ items: { 'engine_by_size.S': { value: ['glimmer-1.5'], reason: 'test', until: new Date(Date.now() + 864e5).toISOString() } } }));
assert.equal(dc.effectiveItem('engine_by_size.S', { seat: 'seat-a', env, poolDoc: pool }).source, 'override');
assert.equal(dc.effectiveItem('engine_by_size.S', { seat: 'seat-b', env, poolDoc: pool }).source, 'default');
// expired override falls back
fs.writeFileSync(path.join(tmp, 'dispatch-config', 'seat-a.json'), JSON.stringify({ items: { 'engine_by_size.S': { value: ['glimmer-1.5'], reason: 'x', until: new Date(Date.now() - 1000).toISOString() } } }));
assert.equal(dc.effectiveItem('engine_by_size.S', { seat: 'seat-a', env, poolDoc: pool }).source, 'default');
// version rollback: older pool version still used
const oldPool = { ...pool, version: 5, dispatch_defaults: { engine_by_size: { S: ['glimmer-1.5'] } } };
const e = dc.effectiveItem('engine_by_size.S', { seat: 'seat-b', env, poolDoc: oldPool, builtinMap: builtin });
assert.equal(e.version, 5); assert.deepEqual(e.value, ['glimmer-1.5', ...builtin.S]);
// invalid default falls to builtin; invalid override only affects that item
const bad = { version: 1, dispatch_defaults: { engine_by_size: { S: ['no-such-engine'] }, max_attempts: 2 } };
assert.equal(dc.effectiveItem('engine_by_size.S', { seat: 'seat-b', env, poolDoc: bad, builtinMap: builtin }).source, 'builtin');
assert.equal(dc.effectiveItem('max_attempts', { seat: 'seat-b', env, poolDoc: bad }).value, 2);
// no pool -> builtin
assert.equal(dc.effectiveItem('engine_by_size.S', { seat: 'seat-b', env, poolDoc: {}, builtinMap: builtin }).source, 'builtin');
// item_key: Item: line wins, lowercased, stable
assert.equal(dc.itemKeyFromText('T1', '# Foo\nItem: My Task\n'), dc.itemKeyFromText('T1', '# different\nItem: my task\n'));
assert.notEqual(dc.itemKeyFromText('T1', '# Foo\n'), dc.itemKeyFromText('T1', '# Bar\n'));
// real failure classification
assert.equal(dc.isRealFailure({ status: 'verify_failed' }), true);
assert.equal(dc.isRealFailure({ status: 'failed', error_category: 'endpoint_busy' }), false);
assert.equal(dc.isRealFailure({ status: 'precondition_failed' }), false);
// countRealFailures
const state = path.join(tmp, 'state'); fs.mkdirSync(state, { recursive: true });
const rows = [
  { item_key: 'k1', status: 'failed' }, { item_key: 'k1', status: 'failed' },
  { item_key: 'k1', status: 'failed', error_category: 'busy' }, { item_key: 'k2', status: 'failed' },
];
fs.writeFileSync(path.join(state, 'dispatch-usage-202612.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
assert.equal(dc.countRealFailures('k1', { ...env, AUTOPILOT_STATE_DIR: state }), 2);
// Review dispatches are not real failures: role reviewer / plan-review, a
// review/ branch, or a readonly flag on the ledger row never counts, while
// plain implementer failures still do (three review failures + one real = 1).
assert.equal(dc.isRealFailure({ status: 'failed', role: 'reviewer' }), false);
assert.equal(dc.isRealFailure({ status: 'failed', role: 'Reviewer' }), false);
assert.equal(dc.isRealFailure({ status: 'failed', role: 'plan-review' }), false);
assert.equal(dc.isRealFailure({ status: 'failed', branch: 'review/01MATMHQ9YV89W8Q315XTZCGCD' }), false);
assert.equal(dc.isRealFailure({ status: 'failed', readonly: true }), false);
assert.equal(dc.isRealFailure({ status: 'failed', role: 'implementer' }), true);
assert.equal(dc.isRealFailure({ status: 'failed', branch: 'feat/dynb1' }), true);
const state3 = path.join(tmp, 'state3'); fs.mkdirSync(state3, { recursive: true });
const reviewRows = [
  { item_key: 'kr', status: 'failed', role: 'reviewer' },
  { item_key: 'kr', status: 'failed', role: 'reviewer' },
  { item_key: 'kr', status: 'failed', role: 'reviewer' },
  { item_key: 'kr', status: 'failed', role: 'implementer' },
];
fs.writeFileSync(path.join(state3, 'dispatch-usage-202612.jsonl'), reviewRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
assert.equal(dc.countRealFailures('kr', { ...env, AUTOPILOT_STATE_DIR: state3 }, Date.UTC(2026, 11, 27)), 1);

// --- round 2: precedence, fill, dotted repos, repo resolution, ledger, locks, status ---
const { execFileSync } = require('child_process');
const until2 = new Date(Date.now() + 864e5).toISOString();
const writeOv = (seat, items) => { fs.mkdirSync(path.join(tmp, 'dispatch-config'), { recursive: true }); fs.writeFileSync(path.join(tmp, 'dispatch-config', `${seat}.json`), JSON.stringify({ items })); };
const ovEntry = (value) => ({ value, reason: 'r2', until: until2 });
// (1)+(2) size override beats default repo; expanded with repo-default remainder, deduped.
const pool2 = { version: 17, dispatch_defaults: { engine_by_size: { S: ['qwen4-a3b', 'glimmer-1.5'] }, engine_by_repo: { autopilot: { S: ['glimmer-1.5', 'qwen4-a3b'] } } } };
writeOv('seat-a', { 'engine_by_size.S': ovEntry(['qwen4-a3b']) });
assert.deepEqual(dc.orderForSize({ seat: 'seat-a', repo: 'autopilot', size: 'S', env, poolDoc: pool2, builtinMap: builtin }).order, ['qwen4-a3b', 'glimmer-1.5']);
// (1) repo override beats size override; (2) fill from size default.
writeOv('seat-a', { 'engine_by_size.S': ovEntry(['glimmer-1.5']), 'engine_by_repo.autopilot.S': ovEntry(['glimmer-1.5']) });
assert.deepEqual(dc.orderForSize({ seat: 'seat-a', repo: 'autopilot', size: 'S', env, poolDoc: pool2, builtinMap: builtin }).order, ['glimmer-1.5', 'qwen4-a3b']);
// (2) size override completed from builtin when no defaults.
writeOv('seat-a', { 'engine_by_size.S': ovEntry(['glimmer-1.5']) });
assert.deepEqual(dc.orderForSize({ seat: 'seat-a', size: 'S', env, poolDoc: {}, builtinMap: { S: ['qwen4-a3b', 'glimmer-1.5'] } }).order, ['glimmer-1.5', 'qwen4-a3b']);
// (4) dotted repo names: size is last segment, repo is the middle.
assert.deepEqual(dc.parseItem('engine_by_repo.revival.3d.S'), { kind: 'engine_by_repo', repo: 'revival.3d', size: 'S', key: 'engine_by_repo.revival.3d.S' });
// (3) resolveRepo: env wins; else git origin last segment sans .git; else dir name.
assert.equal(dc.resolveRepo({ AUTOPILOT_REPO: 'from-env' }, tmp), 'from-env');
const gitDir = path.join(tmp, 'ns-host-a-clone'); fs.mkdirSync(gitDir, { recursive: true });
execFileSync('git', ['init', '-q', gitDir]); execFileSync('git', ['-C', gitDir, 'remote', 'add', 'origin', 'https://ns.invalid/ns/host-a/revival.git']);
assert.equal(dc.resolveRepo({}, gitDir), 'revival');
const plainDir = path.join(tmp, 'plain-clone'); fs.mkdirSync(plainDir, { recursive: true });
assert.equal(dc.resolveRepo({}, plainDir), 'plain-clone');
// (9) ledger: only current + previous month; Jan rolls to previous December.
const state2 = path.join(tmp, 'state2'); fs.mkdirSync(state2, { recursive: true });
for (const [f, n] of [['dispatch-usage-202610.jsonl', 5], ['dispatch-usage-202611.jsonl', 1], ['dispatch-usage-202612.jsonl', 1]])
  fs.writeFileSync(path.join(state2, f), Array.from({ length: n }, () => JSON.stringify({ item_key: 'k9', status: 'failed' })).join('\n') + '\n');
assert.equal(dc.countRealFailures('k9', { ...env, AUTOPILOT_STATE_DIR: state2 }, Date.UTC(2026, 11, 27)), 2);
fs.writeFileSync(path.join(state2, 'dispatch-usage-202701.jsonl'), JSON.stringify({ item_key: 'k9', status: 'failed' }) + '\n');
assert.equal(dc.countRealFailures('k9', { ...env, AUTOPILOT_STATE_DIR: state2 }, Date.UTC(2027, 0, 15)), 2); // 202701 + 202612
// (6) stale lock (>30s) is reclaimed; fresh lock times out without running fn.
const lockDir = path.join(tmp, 'thing.lock');
fs.mkdirSync(lockDir); const old = new Date(Date.now() - 31000); fs.utimesSync(lockDir, old, old);
assert.equal(dc.withLockPath(lockDir, () => 42).result, 42);
fs.mkdirSync(lockDir);
let ran = false; const timed = dc.withLockPath(lockDir, () => { ran = true; }, { timeoutMs: 60 });
assert.equal(timed.acquired, false); assert.equal(ran, false); fs.rmSync(lockDir, { recursive: true, force: true });
// (8) status items include overrides for other repos, not just the current one.
writeOv('seat-a', { 'engine_by_size.S': ovEntry(['glimmer-1.5']), 'engine_by_repo.other-repo.S': ovEntry(['glimmer-1.5']) });
dc.recordDispatch({ seat: 'seat-a', repo: 'autopilot', env, poolDoc: pool2, builtinMap: builtin });
const st = dc.readStatus(env);
assert.ok(st.seats.some((s) => s.seat === 'seat-a' && s.items.some((i) => i.item === 'engine_by_repo.other-repo.S' && i.source === 'override')));

console.log('dispatch-config.test.js: ok');
