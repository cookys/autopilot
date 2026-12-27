// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// scripts/p7-watcher-data.test.js — stage-graph plan P7 body, package ① (watcher data): the four facts the band's new slots read.
//   D1 spend    envelope host_today_brain_usd / brain_cap_usd (one shared implementation with hooks/cost-fuse.js)
//   D2 ladder   <scope>.decisions.json `ladder` (latest kind:"ladder" row; counts unchanged)
//   D3 residue  <project_key>.residue.json (async repo-residue-sweep scan, 60 s throttle, failure keeps the old file)
//   D4 stage    <live>/stage/<sid>.json (== scripts/stage-graph.js nodes output; rewritten only on input change)
// Contract: evidence/2026-10-06-stage-graph/p7/contract.md §①. Drives the real createWatcher().tick() with a fake
// clock. Isolation: HOME, AUTOPILOT_LIVE_DIR (/dev/shm), AUTOPILOT_SESSION_MODE_DIR, AUTOPILOT_DISPATCH_RUNS_DIR,
// AUTOPILOT_COSTS_FILE and every fixture repo live under mkdtemp dirs; nothing touches the real stores.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createWatcher } = require('../src/status/runs-watch');
const { scopeFromCwd } = require('../src/status/project-key');
const { buildDecisionsSidecar } = require('../src/status/decisions-sidecar');
const { createResiduePublisher, buildResidueFact } = require('../src/status/residue');
const { loadResidueConfig } = require('./lib/residue-config.js');
const { sumTodayTierSpend, createTierSpendReader, loadCostFuseConfig } = require('./lib/brain-spend');
const { validateJsonSchema } = require('./validate-json-schema.js');
const schemaOf = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', n), 'utf8'));

// repo-residue-sweep keeps a worktree with activity in the last 24h out of every removal path (33b4a07a3); the residue fixtures here are all
// brand new, so the guard is off for this file (hooks/tests/lib.sh does the same for the shell suites; residue-recent-activity.test.sh tests the guard).
process.env.AUTOPILOT_RESIDUE_RECENT_HOURS = '0';

const REPO_ROOT = path.join(__dirname, '..');
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const utcDay = () => new Date().toISOString().slice(0, 10); // computed at write time: a run across 00:00 UTC must not flake

function git(cwd, ...a) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function mk() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'p7d-'));
  const live = fs.mkdtempSync(path.join('/dev/shm', 'autopilot-test-p7d-'));
  fs.chmodSync(live, 0o700);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  const scope = scopeFromCwd(repo);
  const common = scope.repo_identity.replace(/^git-common-dir:/, '');
  const env = {
    PATH: process.env.PATH, HOME: path.join(base, 'home'), AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_SESSION_MODE_DIR: path.join(base, 'markers'), AUTOPILOT_DISPATCH_RUNS_DIR: path.join(base, 'runs'),
    AUTOPILOT_COSTS_FILE: path.join(base, 'costs.jsonl'), TMPDIR: base,
  };
  for (const d of [env.HOME, path.join(env.HOME, '.autopilot'), env.AUTOPILOT_SESSION_MODE_DIR, env.AUTOPILOT_DISPATCH_RUNS_DIR]) fs.mkdirSync(d, { recursive: true });
  const ctx = { base, live, repo, scope, common, env, now: NOW };
  ctx.cleanup = () => { fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(live, { recursive: true, force: true }); };
  ctx.watcher = (extraEnv = {}) => createWatcher({ key: scope.project_key, env: { ...env, ...extraEnv }, cwd: repo, collect: () => [], now: () => ctx.now, render: null });
  ctx.tick = (w) => { const r = w.tick(); assert.equal(r.error, undefined); return r; };
  ctx.envelope = () => JSON.parse(fs.readFileSync(path.join(live, 'runs', `${scope.project_key}.json`), 'utf8'));
  ctx.sidecar = (kind) => {
    const f = path.join(live, 'runs', `${scope.project_key}.${kind}.json`);
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  };
  return ctx;
}

function writeCosts(ctx, rows) {
  fs.writeFileSync(ctx.env.AUTOPILOT_COSTS_FILE, rows.map((r) => JSON.stringify({ ts: `${utcDay()}T01:00:00.000Z`, session: 's1', ...r })).join('\n') + '\n');
}
function writeConfig(ctx, cf) {
  fs.writeFileSync(path.join(ctx.env.HOME, '.autopilot', 'config.json'), JSON.stringify({ cost_fuse: cf }));
}

// ---- D1 ----------------------------------------------------------------------------------------------------------------
test('D1 envelope carries host-today brain-tier spend (cents) and the cap from config', () => {
  const ctx = mk();
  try {
    writeCosts(ctx, [
      { model: 'claude-fable-5-1', cost_usd: 12.3456 }, { model: 'claude-opus-5-5', cost_usd: 3.2 },
      { model: 'claude-sonnet-5-5', cost_usd: 99 }, { model: 'claude-fable-5-1', cost_usd: 7, ts: '2020-01-01T00:00:00.000Z' },
    ]);
    writeConfig(ctx, { daily_usd_brain: 80 });
    ctx.tick(ctx.watcher());
    const e = ctx.envelope();
    assert.equal(e.host_today_brain_usd, 15.55);
    assert.equal(e.brain_cap_usd, 80);
    assert.ok(e.host_today_usd > 15.55, 'all-tier host spend still published and larger');
    assert.equal(validateJsonSchema(schemaOf('runs-live.schema.json'), e).valid, true, 'envelope still validates against runs-live.schema.json');
  } finally { ctx.cleanup(); }
});

test('D1 env override AUTOPILOT_COST_FUSE_DAILY_USD wins over config; default cap 150; missing costs file -> null', () => {
  const ctx = mk();
  try {
    writeConfig(ctx, { daily_usd_brain: 80 });
    ctx.tick(ctx.watcher({ AUTOPILOT_COST_FUSE_DAILY_USD: '200' }));
    assert.equal(ctx.envelope().brain_cap_usd, 200);
    assert.equal(ctx.envelope().host_today_brain_usd, null, 'no costs file: null, not 0');
    fs.rmSync(path.join(ctx.env.HOME, '.autopilot', 'config.json'));
    ctx.now += 100000;
    ctx.tick(ctx.watcher());
    assert.equal(ctx.envelope().brain_cap_usd, 150);
  } finally { ctx.cleanup(); }
});

test('D1 watcher reports the shared module\'s answer for the same fixture', () => {
  const ctx = mk();
  try {
    writeCosts(ctx, [{ model: 'claude-fable-5-1', cost_usd: 12.3456 }, { model: 'claude-opus-5-5', cost_usd: 3.2 }, { model: 'claude-sonnet-5-5', cost_usd: 99 }]);
    writeConfig(ctx, { daily_usd_brain: 1, mode: 'warn' });
    ctx.tick(ctx.watcher());
    const e = ctx.envelope();
    assert.equal(e.brain_cap_usd, 1);
    const cfg = loadCostFuseConfig({ env: ctx.env, home: ctx.env.HOME });
    assert.equal(Math.round(sumTodayTierSpend(ctx.env.AUTOPILOT_COSTS_FILE, new Set(cfg.tiers)) * 100) / 100, e.host_today_brain_usd);
  } finally { ctx.cleanup(); }
});

test('D1 subagent rows are excluded from the brain spend (one-shot sum and incremental reader); main rows still count', () => {
  const ctx = mk();
  try {
    writeCosts(ctx, [
      { model: 'claude-opus-5-5', cost_usd: 4 },
      { model: 'claude-opus-5-5', cost_usd: 50, sidechain: true, agent_id: 'aaa111' },
      { model: 'claude-opus-5-5', cost_usd: 60, agent_id: 'bbb222' },
    ]);
    const tiers = new Set(loadCostFuseConfig({ env: ctx.env, home: ctx.env.HOME }).tiers);
    assert.equal(sumTodayTierSpend(ctx.env.AUTOPILOT_COSTS_FILE, tiers), 4);
    const r = createTierSpendReader(ctx.env.AUTOPILOT_COSTS_FILE).read();
    assert.equal(r.ok, true);
    assert.equal(r.todaySpend(tiers), 4);
  } finally { ctx.cleanup(); }
});

test('D1 incremental: an appended row is picked up; a shrunk or rotated file is re-read in full', () => {
  const ctx = mk();
  try {
    writeConfig(ctx, { daily_usd_brain: 80 });
    writeCosts(ctx, [{ model: 'claude-fable-5-1', cost_usd: 10 }]);
    const w = ctx.watcher();
    ctx.tick(w);
    assert.equal(ctx.envelope().host_today_brain_usd, 10);
    // append (the reader must count only the new row; a double-count would give 25)
    fs.appendFileSync(ctx.env.AUTOPILOT_COSTS_FILE, `${JSON.stringify({ ts: `${utcDay()}T02:00:00.000Z`, session: 's1', model: 'claude-opus-5-5', cost_usd: 5 })}\n`);
    ctx.now += 15000;
    ctx.tick(w);
    assert.equal(ctx.envelope().host_today_brain_usd, 15);
    // a partial last line is not parsed until it completes
    fs.appendFileSync(ctx.env.AUTOPILOT_COSTS_FILE, `{"ts":"${utcDay()}T03:00:00.000Z","session":"s1","model":"claude-fable-5-1",`);
    ctx.now += 15000;
    ctx.tick(w);
    assert.equal(ctx.envelope().host_today_brain_usd, 15);
    fs.appendFileSync(ctx.env.AUTOPILOT_COSTS_FILE, '"cost_usd":1}\n');
    ctx.now += 15000;
    ctx.tick(w);
    assert.equal(ctx.envelope().host_today_brain_usd, 16);
    // shrink: the file is replaced by a shorter one -> full re-read
    writeCosts(ctx, [{ model: 'claude-fable-5-1', cost_usd: 2 }]);
    ctx.now += 15000;
    ctx.tick(w);
    assert.equal(ctx.envelope().host_today_brain_usd, 2);
    // rotation to a LONGER file (size alone cannot tell): the inode changes -> full re-read
    const rotated = `${ctx.env.AUTOPILOT_COSTS_FILE}.new`;
    fs.writeFileSync(rotated, [3, 4, 5].map((c) => JSON.stringify({ ts: `${utcDay()}T01:00:00.000Z`, session: 's9', model: 'claude-fable-5-1', cost_usd: c })).join('\n') + '\n');
    fs.renameSync(rotated, ctx.env.AUTOPILOT_COSTS_FILE);
    ctx.now += 15000;
    ctx.tick(w);
    assert.equal(ctx.envelope().host_today_brain_usd, 12);
  } finally { ctx.cleanup(); }
});

test('D1 an existing but unreadable costs file publishes null, never 0', { skip: typeof process.getuid === 'function' && process.getuid() === 0 }, () => {
  const ctx = mk();
  try {
    writeCosts(ctx, [{ model: 'claude-fable-5-1', cost_usd: 10 }]);
    fs.chmodSync(ctx.env.AUTOPILOT_COSTS_FILE, 0o000);
    ctx.tick(ctx.watcher());
    assert.equal(ctx.envelope().host_today_brain_usd, null);
    assert.equal(ctx.envelope().brain_cap_usd, 150);
    fs.chmodSync(ctx.env.AUTOPILOT_COSTS_FILE, 0o600);
  } finally { ctx.cleanup(); }
});

// ---- D2 ----------------------------------------------------------------------------------------------------------------
test('D2 ladder = latest ladder row under the repo+root filter; telemetry stays out of rows/count', () => {
  const scope = { project_key: 'k', repo_identity: 'git-common-dir:/r', root_run_id: null };
  const row = (o) => ({ repo_identity: 'git-common-dir:/r', ...o });
  const ledgers = [{ source: 'ledger_default', rows: [
    row({ kind: 'decision', decision_id: 'd1', ts: '2026-10-09T01:00:00.000Z', rationale: 'x' }),
    row({ kind: 'ladder', rung: 'U1', ts: '2026-10-09T02:00:00.000Z' }),
    row({ kind: 'ladder', rung: 'U3', ts: '2026-10-09T04:00:00.000Z' }),
    row({ kind: 'ladder', rung: 'U2', ts: '2026-10-09T03:00:00.000Z' }), // earlier ts, later in the file: not the latest
    row({ kind: 'ladder', rung: 'U5', ts: '2026-10-09T09:00:00.000Z', repo_identity: 'git-common-dir:/other' }), // foreign repo
    row({ kind: 'ladder', rung: 'U4', ts: '2026-10-09T08:00:00.000Z', root_run_id: 'root-x' }), // other root
    row({ kind: 'ladder', rung: 'U9', ts: '2026-10-09T10:00:00.000Z' }), // invalid rung ignored
    row({ kind: 'ladder', rung: 'U0' }), // no ts: ignored even though it is last in file order
    row({ kind: 'ladder', rung: 'U1', ts: 'not-a-date' }), // invalid ts: ignored
    row({ kind: 'ladder', rung: 'U2', ts: '2026-10-09' }), // date without time: ignored
    row({ kind: 'ladder', rung: 'U5', ts: '2026-02-30T00:00:00Z' }), // lexically valid, calendar-invalid (Date -> Mar 2): must not win
    row({ kind: 'ladder', rung: 'U5', ts: '2026-10-09T24:00:00Z' }), // 24:00 rolls to the next day: ignored
  ] }];
  const s = buildDecisionsSidecar({ scope, ledgers, runs: [], wired: [] });
  assert.deepEqual(s.ladder, { rung: 'U3', at: '2026-10-09T04:00:00.000Z' });
  assert.equal(s.count, 1, 'ladder rows are not counted');
  assert.equal(s.rows.length, 1);
  const rooted = buildDecisionsSidecar({ scope: { ...scope, root_run_id: 'root-x' }, ledgers, runs: [], wired: [] });
  assert.deepEqual(rooted.ladder, { rung: 'U4', at: '2026-10-09T08:00:00.000Z' });
  assert.equal(buildDecisionsSidecar({ scope, ledgers: [{ source: 'ledger_default', rows: [] }], runs: [], wired: [] }).ladder, null);
  const onlyBad = [{ source: 'ledger_default', rows: [row({ kind: 'ladder', rung: 'U2' }), row({ kind: 'ladder', rung: 'U3', ts: 'garbage' })] }];
  assert.equal(buildDecisionsSidecar({ scope, ledgers: onlyBad, runs: [], wired: [] }).ladder, null, 'rows with a missing / invalid ts never produce a ladder');
  const calendar = [{ source: 'ledger_default', rows: [row({ kind: 'ladder', rung: 'U1', ts: '2026-01-15T00:00:00.000Z' }), row({ kind: 'ladder', rung: 'U5', ts: '2026-02-30T00:00:00Z' })] }];
  assert.deepEqual(buildDecisionsSidecar({ scope, ledgers: calendar, runs: [], wired: [] }).ladder, { rung: 'U1', at: '2026-01-15T00:00:00.000Z' }, '2026-02-30 (Date -> Mar 2) later in file order does not win');
  const offset = [{ source: 'ledger_default', rows: [row({ kind: 'ladder', rung: 'U4', ts: '2026-10-09T12:00:00+08:00' })] }];
  assert.deepEqual(buildDecisionsSidecar({ scope, ledgers: offset, runs: [], wired: [] }).ladder, { rung: 'U4', at: '2026-10-09T04:00:00.000Z' }, 'at is normalised to a UTC ISO string');
});

test('D2 the watcher publishes ladder in <project>.decisions.json', () => {
  const ctx = mk();
  try {
    const ledger = path.join(ctx.common, 'autopilot', 'ledger', 'decisions.jsonl');
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    const r = (o) => JSON.stringify({ repo_identity: ctx.scope.repo_identity, ...o });
    fs.writeFileSync(ledger, [r({ kind: 'ladder', rung: 'U2', ts: iso(NOW - 5000) }), r({ kind: 'ladder', rung: 'U3', ts: iso(NOW - 1000) })].join('\n') + '\n');
    ctx.tick(ctx.watcher());
    const s = ctx.sidecar('decisions');
    assert.deepEqual(s.ladder, { rung: 'U3', at: iso(NOW - 1000) });
    assert.equal(s.count, 0);
    assert.equal(validateJsonSchema(schemaOf('decisions-sidecar.schema.json'), s).valid, true, 'sidecar validates against decisions-sidecar.schema.json');
  } finally { ctx.cleanup(); }
});

// ---- D3 ----------------------------------------------------------------------------------------------------------------
function residueFixture() {
  const ctx = mk();
  const wtClean = path.join(ctx.base, 'wt-clean');
  const wtDirty = path.join(ctx.base, 'wt-dirty');
  git(ctx.repo, 'worktree', 'add', '-q', wtClean, '-b', 'clean-branch');
  git(ctx.repo, 'worktree', 'add', '-q', wtDirty, '-b', 'dirty-branch');
  fs.writeFileSync(path.join(wtDirty, 'untracked.txt'), 'x');
  return ctx;
}
const publisherOf = (ctx, extra = {}) => {
  fs.mkdirSync(path.join(ctx.live, 'runs'), { recursive: true });
  const logs = [];
  const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, t); fs.renameSync(`${f}.tmp`, f); };
  return { logs, pub: createResiduePublisher({ runsDir: path.join(ctx.live, 'runs'), key: ctx.scope.project_key, repo: ctx.repo, writeAtomic, log: (m) => logs.push(m), now: () => ctx.now, throttleS: 60, ...extra }) };
};

test('D3 residue: one clean-integrated + one dirty worktree -> reapable_worktrees 1; throttled; second call within 60 s does not spawn', async () => {
  const ctx = residueFixture();
  try {
    const { pub, logs } = publisherOf(ctx);
    const p = pub.publish({ nowMs: ctx.now });
    assert.ok(p, 'first call spawns a scan');
    assert.equal(pub.publish({ nowMs: ctx.now + 1000 }), null, 'never two at once');
    assert.equal(await p, true);
    const fact = JSON.parse(fs.readFileSync(pub.file, 'utf8'));
    assert.equal(fact.schema, 'autopilot.residue/1');
    assert.equal(fact.project_key, ctx.scope.project_key);
    assert.equal(fact.reapable_worktrees, 1);
    assert.deepEqual(fact.by_class, { 'clean-integrated': 1, dirty: 1 });
    assert.equal(validateJsonSchema(schemaOf('residue.schema.json'), fact).valid, true, 'residue validates against residue.schema.json');
    assert.equal(fact.source, 'repo-residue-sweep scan');
    // throttle: still inside 60 s of the first start -> no spawn, file untouched
    const mtime = fs.statSync(pub.file).mtimeMs;
    assert.equal(pub.publish({ nowMs: ctx.now + 59000 }), null);
    assert.equal(fs.statSync(pub.file).mtimeMs, mtime);
    // after the window a new scan runs
    assert.ok(pub.publish({ nowMs: ctx.now + 61000 }));
    assert.deepEqual(logs, []);
  } finally { ctx.cleanup(); }
});

test('D3 residue: every scan spawn carries --deadline-ms (the sweep soft deadline), and a scanDeadlineMs override is honoured (Fleet-Task 01M9SEWDGX2VX7PZHN0W8Q1HAW)', async () => {
  const ctx = mk();
  try {
    const argsFile = path.join(ctx.base, 'spawn-args.json');
    const stub = path.join(ctx.base, 'sweep-args-stub.js');
    const stubBody = 'require("fs").writeFileSync(' + JSON.stringify(argsFile) + ', JSON.stringify(process.argv.slice(2))); process.stdout.write(JSON.stringify({ worktrees: [], needs_human: [] }));';
    fs.writeFileSync(stub, stubBody);
    const { pub } = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo });
    const p1 = pub.publish({ nowMs: ctx.now });
    assert.ok(p1);
    await p1; // await the publish promise: a fixed delay races slow git resolution / child startup
    const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    const i = args.indexOf('--deadline-ms');
    assert.ok(i > 0, `the spawn carries --deadline-ms: ${args.join(' ')}`);
    assert.equal(Number(args[i + 1]), 30000, 'the default soft deadline is 30 s');
    // an override reaches the child too. pub2 shares pub1's repo (and its shared scan cache), so the cache is
    // removed first: the point of this assertion is that the override reaches the SPAWN, and a cache hit would
    // skip the spawn entirely (the sharing itself is asserted by the S1 tests below).
    fs.rmSync(argsFile, { force: true });
    fs.rmSync(path.join(ctx.common, 'autopilot-residue-scan.json'), { force: true });
    const { pub: pub2 } = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo, scanDeadlineMs: 1234 });
    const p2 = pub2.publish({ nowMs: ctx.now + 61000 });
    assert.ok(p2);
    await p2;
    const args2 = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    const j = args2.indexOf('--deadline-ms');
    assert.equal(Number(args2[j + 1]), 1234, 'scanDeadlineMs overrides the default');
  } finally { ctx.cleanup(); }
});

test('D3 residue: an unchanged repo is not rescanned every throttle window; a ref change or the max age forces one', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [], needs_human: [] }));`);
    const { pub } = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo });
    const scans = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
    let t = ctx.now;
    const tick = async (dt) => { t += dt; const p = pub.publish({ nowMs: t }); if (p) await p; };
    await tick(0);
    assert.equal(scans(), 1, 'first tick scans');
    for (let i = 0; i < 20; i += 1) await tick(61000); // 20 throttle windows (~20 min) would be 20 scans before; 15 min max age allows one more
    assert.ok(scans() <= 3, `unchanged repo: ${scans()} scans in 20 windows`);
    const before = scans();
    git(ctx.repo, 'branch', 'new-branch');
    await tick(61000);
    assert.equal(scans(), before + 1, 'a new branch ref forces a scan');
    await tick(61000);
    assert.equal(scans(), before + 1, 'and then it is quiet again');
    // switching to another repository must not be suppressed by the previous repo's unchanged fingerprint
    const other = path.join(ctx.base, 'other-repo');
    fs.mkdirSync(other);
    git(other, 'init', '-q');
    git(other, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
    ctx.repo = other;
    await tick(61000);
    assert.equal(scans(), before + 2, 'a different main worktree is scanned at once');
  } finally { ctx.cleanup(); }
});

// A scan that ran out of time is the one failure that does NOT get the RETRY_S short retry: the box already spent
// a whole scan on it, so the next attempt waits the full interval. The fake native scan below is the probe: it
// appends one character to a counter per run, so "how many scans ran" is a fact, not an inference. `publisherOf`
// takes the native path only when it is NOT given a `sweep` (apScan is resolved only when `sweep === SWEEP`).
function fakeApScan(ctx, counter, body) {
  const bin = path.join(ctx.base, 'fake-ap-scan');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf 'x' >> ${JSON.stringify(counter)}\n${body}\n`, { mode: 0o755 });
  return bin;
}
async function withApScan(bin, fn) {
  const prev = process.env.AUTOPILOT_AP_SCAN;
  process.env.AUTOPILOT_AP_SCAN = bin;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_AP_SCAN; else process.env.AUTOPILOT_AP_SCAN = prev;
  }
}

test('D3 residue: a scan that TIMES OUT waits the whole interval instead of retrying after RETRY_S (negative control: call retrySoon on the timeout path and the +301 s publish comes back null, and the scan count is 1 where it must be 2)', async () => {
  const ctx = residueFixture();
  const counter = path.join(ctx.base, 'scans.count');
  const bin = fakeApScan(ctx, counter, 'exit 4');
  try {
    await withApScan(bin, async () => {
      const { pub, logs } = publisherOf(ctx, { throttleS: 1800 });
      assert.equal(await pub.publish({ nowMs: ctx.now }), false, logs.join('\n'));
      assert.equal(pub.publish({ nowMs: ctx.now + 301000 }), null, 'a timed-out scan does not get the 300 s retry');
      const p = pub.publish({ nowMs: ctx.now + 1801000 });
      assert.ok(p, 'the whole interval has passed, so the next scan is due');
      assert.equal(await p, false);
      assert.equal(fs.readFileSync(counter, 'utf8').length, 2, 'one scan per interval, no extra scan on the retry path');
    });
  } finally { ctx.cleanup(); }
});

test('D3 residue: ap-scan exit 3 is an ordinary failure and keeps the 300 s retry (a timeout is exit 4, not 3)', async () => {
  const ctx = residueFixture();
  const counter = path.join(ctx.base, 'scans.count');
  const bin = fakeApScan(ctx, counter, 'exit 3');
  try {
    await withApScan(bin, async () => {
      const { pub } = publisherOf(ctx, { throttleS: 1800 });
      assert.equal(await pub.publish({ nowMs: ctx.now }), false);
      const p = pub.publish({ nowMs: ctx.now + 301000 });
      assert.ok(p, 'exit 3 keeps the short retry: due again after RETRY_S');
      assert.equal(await p, false);
    });
  } finally { ctx.cleanup(); }
});

test('D3 residue: a scan slower than the lock wait is waited out and its report published (lockWaitMs 1 s, the scan runs 12 s; negative control: hold the lock child only 10 s past the wait and publish returns false)', async () => {
  const ctx = residueFixture();
  const counter = path.join(ctx.base, 'scans.count');
  const bin = fakeApScan(ctx, counter, `sleep 12\nprintf '%s\\n' '{"command":"scan","worktrees":[],"needs_human":[]}'`);
  try {
    await withApScan(bin, async () => {
      const { pub, logs } = publisherOf(ctx, { lockWaitMs: 1000, throttleS: 1800 });
      assert.equal(await pub.publish({ nowMs: ctx.now }), true, logs.join('\n'));
      assert.equal(fs.readFileSync(counter, 'utf8').length, 1, 'exactly one scan: the parent outwaits the child instead of starting a second one');
      assert.ok(fs.existsSync(pub.file), 'the waited-out scan finished and its report was published');
    });
  } finally { ctx.cleanup(); }
});

// ---- S1 cross-seat shared scan cache (Fleet-Task 01MA2NT7CXBBXXWECXJG2EMNA3, cpu4 §1.5) --------------------------------
// The shared cache lives in <git-common-dir>/autopilot-residue-scan.json: two publishers (two seats) on the same
// repo must not each spawn a full scan while the fingerprint is unchanged. The counting stub below is the
// spawn-count probe; the negative control is called out in each test that proves one.

test('S1 residue: two publishers on the same repo spawn ONE scan while the fingerprint is unchanged inside 600 s (negative control: remove the readScanCache read from publish() and the second publisher spawns again — scans 2)', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [], needs_human: [] }));`);
    const cacheFile = path.join(ctx.common, 'autopilot-residue-scan.json');
    // Seat A (key A) and seat B (key B) — different project keys, different fact files, ONE shared cache.
    const a = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo, maxAgeS: 600 });
    const bRuns = path.join(ctx.base, 'runs-b');
    fs.mkdirSync(bRuns, { recursive: true });
    const bLogs = [];
    const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, t); fs.renameSync(`${f}.tmp`, f); };
    const b = createResiduePublisher({ runsDir: bRuns, key: 'seat-b', repo: ctx.repo, writeAtomic, log: (m) => bLogs.push(m), now: () => ctx.now, sweep: stub, throttleS: 60, maxAgeS: 600 });
    const scans = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
    // A scans first and writes the cache.
    assert.equal(await a.pub.publish({ nowMs: ctx.now }), true);
    assert.equal(scans(), 1);
    assert.ok(fs.existsSync(cacheFile), 'the scan wrote the shared cache into the git common dir');
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(cached.schema, 'autopilot.residue-scan-cache/1');
    assert.ok(typeof cached.fingerprint === 'string' && cached.fingerprint.length > 0, 'the entry carries the fingerprint');
    assert.equal(typeof cached.scanned_at, 'number');
    assert.ok(Array.isArray(cached.report.worktrees), 'the entry carries the report body');
    // B publishes 5 minutes later on the SAME repo: same fingerprint, cache younger than 600 s -> no spawn.
    assert.equal(await b.publish({ nowMs: ctx.now + 300000 }), true);
    assert.equal(scans(), 1, 'the second seat published from the shared cache: one spawn total in 600 s');
    const bFact = JSON.parse(fs.readFileSync(path.join(bRuns, 'seat-b.residue.json'), 'utf8'));
    assert.equal(bFact.project_key, 'seat-b');
    assert.equal(validateJsonSchema(schemaOf('residue.schema.json'), bFact).valid, true, 'the cached publish validates');
    // A still within the TTL: also from the cache, still one spawn.
    assert.equal(await a.pub.publish({ nowMs: ctx.now + 590000 }), true);
    assert.equal(scans(), 1, 'still one spawn inside 600 s');
    // Past the TTL (and past the 60 s per-publisher throttle of the previous start): the entry is stale, so an
    // unchanged fingerprint scans again — the TTL is the rescan floor.
    assert.equal(await a.pub.publish({ nowMs: ctx.now + 651000 }), true);
    assert.equal(scans(), 2, 'after the TTL the unchanged fingerprint scans again');
    assert.deepEqual(bLogs, []);
  } finally { ctx.cleanup(); }
});

test('S1 residue: a fingerprint change forces a rescan even inside the TTL, and the new scan rewrites the shared cache', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [], needs_human: [] }));`);
    const cacheFile = path.join(ctx.common, 'autopilot-residue-scan.json');
    const a = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo });
    const scans = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
    assert.equal(await a.pub.publish({ nowMs: ctx.now }), true);
    assert.equal(scans(), 1);
    const firstEntry = fs.readFileSync(cacheFile, 'utf8');
    // A ref change inside the TTL: the fingerprint no longer matches the cache -> immediate rescan.
    git(ctx.repo, 'branch', 's1-change');
    assert.equal(await a.pub.publish({ nowMs: ctx.now + 61000 }), true);
    assert.equal(scans(), 2, 'a changed fingerprint scans even inside the TTL');
    assert.notEqual(fs.readFileSync(cacheFile, 'utf8'), firstEntry, 'the shared cache was rewritten for the new fingerprint');
    // The next publish within the TTL is served from the new cache entry: no third scan.
    assert.equal(await a.pub.publish({ nowMs: ctx.now + 122000 }), true);
    assert.equal(scans(), 2, 'the rewritten cache serves the unchanged fingerprint');
  } finally { ctx.cleanup(); }
});

test('S1 residue: a corrupt or old-format shared cache falls back to a full scan and never shows wrong numbers', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    // The stub report carries a marker the fact file must show when it comes from a real scan.
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [{ class: 'dirty' }], needs_human: [] }));`);
    const cacheFile = path.join(ctx.common, 'autopilot-residue-scan.json');
    const { pub, logs } = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo, maxAgeS: 600 });
    const scans = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
    const fact = () => JSON.parse(fs.readFileSync(pub.file, 'utf8'));
    // 1. Corrupt JSON: full scan, correct numbers, no wrong numbers from the broken file.
    fs.writeFileSync(cacheFile, '{not json');
    assert.equal(await pub.publish({ nowMs: ctx.now }), true);
    assert.equal(scans(), 1, 'a corrupt cache forces a scan');
    assert.equal(fact().by_class.dirty, 1);
    assert.deepEqual(logs, [], 'a corrupt cache is not an error: it falls back silently');
    // 2. Old format (no schema field, a bare report): treated as no cache.
    fs.writeFileSync(cacheFile, JSON.stringify({ worktrees: [{ class: 'clean-integrated' }] }));
    assert.equal(await pub.publish({ nowMs: ctx.now + 61000 }), true);
    assert.equal(scans(), 2, 'an old-format cache forces a scan');
    assert.deepEqual(fact().by_class, { dirty: 1 }, 'the old-format file never fed the panel');
    // 3. Foreign schema but valid-looking body: still a scan, still the stub's numbers.
    fs.writeFileSync(cacheFile, JSON.stringify({ schema: 'autopilot.residue/1', fingerprint: 'x', scanned_at: Date.now(), report: { worktrees: [{ class: 'live' }] } }));
    assert.equal(await pub.publish({ nowMs: ctx.now + 122000 }), true);
    assert.equal(scans(), 3, 'a foreign-schema cache forces a scan');
    assert.deepEqual(fact().by_class, { dirty: 1 });
    // 4. A stale entry (fingerprint matches, scanned_at too old): scan, fresh numbers.
    const good = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); // the last scan rewrote the cache
    fs.writeFileSync(cacheFile, JSON.stringify({ ...good, scanned_at: Date.now() - 601000 }));
    assert.equal(await pub.publish({ nowMs: ctx.now + 183000 }), true);
    assert.equal(scans(), 4, 'a stale cache entry forces a scan');
    assert.deepEqual(fact().by_class, { dirty: 1 });
    // 5. The cache the last scan wrote is fresh and serves the next publish (no fifth scan).
    assert.equal(await pub.publish({ nowMs: ctx.now + 244000 }), true);
    assert.equal(scans(), 4, 'the rewritten fresh cache serves the publish');
    assert.equal(validateJsonSchema(schemaOf('residue.schema.json'), fact()).valid, true);
  } finally { ctx.cleanup(); }
});

test('D3 residue: clean-integrated + missing-dir + dirty -> reapable_worktrees 2 (a deleted worktree directory counts)', async () => {
  const ctx = residueFixture();
  try {
    const wtGone = path.join(ctx.base, 'wt-gone');
    git(ctx.repo, 'worktree', 'add', '-q', wtGone, '-b', 'gone-branch');
    fs.rmSync(wtGone, { recursive: true, force: true }); // no `git worktree prune`: git still lists it
    const { pub } = publisherOf(ctx);
    assert.equal(await pub.publish({ nowMs: ctx.now }), true);
    const fact = JSON.parse(fs.readFileSync(pub.file, 'utf8'));
    assert.deepEqual(fact.by_class, { 'clean-integrated': 1, 'missing-dir': 1, dirty: 1 });
    assert.equal(fact.reapable_worktrees, 2);
  } finally { ctx.cleanup(); }
});

test('D3 residue: a watcher whose cwd is a linked worktree still scans the main worktree (the main checkout is never counted)', async () => {
  const ctx = residueFixture();
  try {
    const { pub } = publisherOf(ctx, { repo: path.join(ctx.base, 'wt-clean') });
    assert.equal(await pub.publish({ nowMs: ctx.now }), true);
    assert.equal(JSON.parse(fs.readFileSync(pub.file, 'utf8')).reapable_worktrees, 1, 'the sweep is pointed at the main worktree (excluded); wt-clean counts, wt-dirty does not');
  } finally { ctx.cleanup(); }
});

// ---- residue auto-reap R4: the additive needs_human fields from <git-common-dir>/autopilot-residue-auto.json ----
const autoRecord = (over = {}) => ({
  schema: 'autopilot.residue-auto/1', ran_at: '2026-10-09T01:00:00.000Z', removed: [{ path: '/x/a' }, { path: '/x/b' }], archived: [{ branch: 'hands/z' }],
  needs_human: [
    { kind: 'worktree', path: '/x/dirty', class: 'dirty', age_days: 3.5, bytes: 1048576, reason: 'failure', command: 'git worktree remove --force /x/dirty' },
    { kind: 'branch', branch: 'feature/old', class: 'unintegrated-branch', age_days: 20, bytes: null, reason: null, command: 'git branch -D feature/old' },
  ],
  needs_human_count: 2, needs_human_bytes: 1048576, ...over,
});
const writeAuto = (ctx, rec) => fs.writeFileSync(path.join(ctx.repo, '.git', 'autopilot-residue-auto.json'), typeof rec === 'string' ? rec : JSON.stringify(rec));

const needsOf = (fact, name) => fact.needs_human.find((e) => e.path && e.path.endsWith(`/${name}`));

test('S1 residue: the fingerprint key no longer carries autopilot-residue-auto.json — rewriting that file does not invalidate the fingerprint', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [], needs_human: [] }));`);
    const { pub } = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo });
    const scans = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
    assert.equal(await pub.publish({ nowMs: ctx.now }), true);
    assert.equal(scans(), 1);
    // reap --auto rewrote the auto record: with the old key the fingerprint would change and force a scan.
    writeAuto(ctx, autoRecord());
    fs.writeFileSync(path.join(ctx.common, 'autopilot-residue-auto.json'), JSON.stringify(autoRecord({ removed: [{ path: '/x/a' }, { path: '/x/b' }, { path: '/x/c' }] })));
    assert.equal(await pub.publish({ nowMs: ctx.now + 61000 }), true);
    assert.equal(scans(), 1, 'the auto record rewrite does not invalidate the fingerprint (no scan)');
    // ...but the auto record is still read fresh for the additive fields on a real scan (R4 behaviour kept).
    git(ctx.repo, 'branch', 'auto-key-probe');
    assert.equal(await pub.publish({ nowMs: ctx.now + 122000 }), true);
    assert.equal(scans(), 2, 'a real ref change still scans');
    assert.equal(JSON.parse(fs.readFileSync(pub.file, 'utf8')).auto_removed_count, 3, 'the fresh auto record is read on the scan');
  } finally { ctx.cleanup(); }
});


test('R4 residue: the list comes from the scan, sizes by path from the auto record, auto_* from the record; the fact validates and the schema id is unchanged', async () => {
  const ctx = residueFixture();
  try {
    const dirtyPath = fs.realpathSync(path.join(ctx.base, 'wt-dirty'));
    writeAuto(ctx, autoRecord({ needs_human: [{ kind: 'worktree', path: dirtyPath, class: 'dirty', age_days: 3.5, bytes: 1048576, reason: 'failure', command: 'x' }], needs_human_count: 99, needs_human_bytes: 99 }));
    const { pub, logs } = publisherOf(ctx);
    assert.equal(await pub.publish({ nowMs: ctx.now }), true);
    const fact = JSON.parse(fs.readFileSync(pub.file, 'utf8'));
    assert.equal(fact.schema, 'autopilot.residue/1');
    assert.equal(fact.reapable_worktrees, 1, 'the scan part is unchanged');
    assert.equal(fact.needs_human_count, 2, 'count = the scan list (wt-dirty + the unmarked wt-clean), not the auto record count');
    assert.equal(needsOf(fact, 'wt-dirty').bytes, 1048576, 'bytes matched by path from the auto record');
    assert.equal(needsOf(fact, 'wt-clean').bytes, null, 'no cached size -> null');
    assert.equal(fact.needs_human_bytes, 1048576, 'sum of the known sizes');
    assert.match(needsOf(fact, 'wt-dirty').command, /status --short/);
    assert.equal(fact.auto_ran_at, '2026-10-09T01:00:00.000Z');
    assert.equal(fact.auto_removed_count, 2);
    assert.equal(fact.auto_archived_count, 1);
    const v = validateJsonSchema(schemaOf('residue.schema.json'), fact);
    assert.equal(v.valid, true, JSON.stringify(v));
    assert.deepEqual(logs, []);
  } finally { ctx.cleanup(); }
});

test('R4 residue: no auto record (never ran, or residue.auto_reap=false) still publishes the list; a foreign/garbage record adds no auto_* and no sizes', async () => {
  const ctx = residueFixture();
  try {
    const { pub } = publisherOf(ctx);
    for (const bad of [null, '{not json', JSON.stringify({ schema: 'other/1', needs_human_count: 5 }), JSON.stringify(autoRecord({ needs_human_count: -1 }))]) {
      if (bad === null) fs.rmSync(path.join(ctx.repo, '.git', 'autopilot-residue-auto.json'), { force: true }); else writeAuto(ctx, bad);
      assert.equal(await pub.publish({ nowMs: ctx.now += 61000 }), true);
      const fact = JSON.parse(fs.readFileSync(pub.file, 'utf8'));
      const tag = String(bad).slice(0, 20);
      assert.equal(fact.needs_human_count, 2, `list published for ${tag}`);
      assert.equal(fact.needs_human.every((e) => e.bytes === null), true, tag);
      assert.equal(fact.needs_human_bytes, null, tag);
      assert.equal('auto_ran_at' in fact, false, `no auto_* for ${tag}`);
      assert.equal(validateJsonSchema(schemaOf('residue.schema.json'), fact).valid, true);
    }
  } finally { ctx.cleanup(); }
});

test('R4 residue: an entry the person resolved after the last auto run disappears on the next scan (the stale auto record does not resurrect it)', async () => {
  const ctx = residueFixture();
  try {
    const dirtyPath = fs.realpathSync(path.join(ctx.base, 'wt-dirty'));
    writeAuto(ctx, autoRecord({ needs_human: [{ kind: 'worktree', path: dirtyPath, class: 'dirty', age_days: 1, bytes: 4096, reason: null, command: 'x' }], needs_human_count: 1 }));
    const { pub } = publisherOf(ctx);
    assert.equal(await pub.publish({ nowMs: ctx.now }), true);
    assert.ok(needsOf(JSON.parse(fs.readFileSync(pub.file, 'utf8')), 'wt-dirty'));
    git(ctx.repo, 'worktree', 'remove', '--force', path.join(ctx.base, 'wt-dirty'));
    assert.equal(await pub.publish({ nowMs: ctx.now += 61000 }), true);
    const fact = JSON.parse(fs.readFileSync(pub.file, 'utf8'));
    assert.equal(needsOf(fact, 'wt-dirty'), undefined);
    assert.equal(fact.needs_human_count, 1);
    assert.equal(fact.needs_human_bytes, null, 'the resolved entry no longer contributes its cached size');
  } finally { ctx.cleanup(); }
});

test('R4 residue: an old archive-ref (kind archive-ref, class archive-old) is counted and published, schema-valid', () => {
  const ref = 'refs/archive/2026-06-01/hands/x';
  const fact = buildResidueFact({ key: 'k', report: { worktrees: [], needs_human: [{ kind: 'archive-ref', ref, class: 'archive-old', age_days: 100, bytes: null, reason: 'archive ref older than 90 days', command: `git update-ref -d ${ref} abc` }, { kind: 'archive-ref', class: 'archive-old', age_days: 1, bytes: null, reason: null, command: 'x' }] }, atMs: 0, auto: null });
  assert.equal(fact.needs_human_count, 1, 'the ref-less entry is dropped, the real one counts');
  assert.equal(fact.needs_human[0].ref, ref);
  assert.equal(validateJsonSchema(schemaOf('residue.schema.json'), fact).valid, true);
});

test('R4 residue: needs_human rows are capped at 20 (the count keeps the true total)', () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ kind: 'branch', branch: `b${i}`, class: 'unintegrated', age_days: 15, bytes: null, reason: null, command: `git branch -D b${i}` }));
  const fact = buildResidueFact({ key: 'k', report: { worktrees: [], needs_human: many }, atMs: 0, auto: null });
  assert.equal(fact.needs_human.length, 20);
  assert.equal(fact.needs_human_count, 30);
  assert.equal(validateJsonSchema(schemaOf('residue.schema.json'), fact).valid, true);
  assert.equal('needs_human_count' in buildResidueFact({ key: 'k', report: { worktrees: [] }, atMs: 0 }), false, 'a scan without needs_human adds no fields');
});

test('R4 residue: the watcher never starts du (sizes come only from the auto record)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'status', 'residue.js'), 'utf8');
  assert.equal(/['"]du['"]/.test(src), false);
});

test('D3 residue: a partial report is published but never cached — a complete cached report for the reverted fingerprint serves the panel instead (negative control: if the partial were written to the shared cache, the cache file would hold partial:true and the next publish would serve the partial)', async () => {
  const ctx = residueFixture();
  try {
    // Stub: complete report on the 1st scan, partial on the 2nd, complete again on the 3rd.
    const counter = path.join(ctx.base, 'scan-count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `const fs = require('fs'); const n = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8').trim() || 0) + 1; fs.writeFileSync(${JSON.stringify(counter)}, String(n)); const partial = n === 2; process.stdout.write(JSON.stringify({ worktrees: [], needs_human: [], ...(partial ? { partial: true } : {}) }));`);
    fs.writeFileSync(counter, '0');
    const { pub } = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo, maxAgeS: 600 });
    const cacheFile = path.join(ctx.common, 'autopilot-residue-scan.json');
    // A: complete scan of repo A — the shared cache now holds A's complete report.
    assert.equal(await pub.publish({ nowMs: ctx.now }), true);
    assert.equal(fs.readFileSync(counter, 'utf8').trim(), '1');
    assert.ok(fs.existsSync(cacheFile), 'the complete scan wrote the shared cache');
    // B: the repo changes (a new branch) so the cache fingerprint cannot match; the scan is
    // partial and published (the file is fresher than the stale one) but NOT cached.
    git(ctx.repo, 'branch', 'partial-window');
    assert.equal(await pub.publish({ nowMs: ctx.now + 61000 }), true);
    assert.equal(fs.readFileSync(counter, 'utf8').trim(), '2');
    // The cache must still hold A's COMPLETE report, not B's partial: a partial that reached the cache would
    // be served to every seat for maxAgeS. (Negative control: drop the !res.partial guard on the cache write
    // and this assertion goes red — the cache file would carry partial:true.)
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(cached.report.partial, undefined, 'the partial report was not written to the shared cache');
    // Back to A within maxAgeS (600 s): delete the branch so the fingerprint returns to A's. The cache still
    // holds A's complete entry and it is fresh, so the next publish serves it — the panel gets a COMPLETE
    // report for the current fingerprint instead of sitting on the partial until the TTL.
    git(ctx.repo, 'branch', '-D', 'partial-window');
    const p3 = pub.publish({ nowMs: ctx.now + 122000 });
    assert.ok(p3, 'the publish ran (cache read, not throttled)');
    await p3;
    assert.equal(fs.readFileSync(counter, 'utf8').trim(), '2', 'no third scan: the complete cached report served the reverted fingerprint');
    const fact = JSON.parse(fs.readFileSync(pub.file, 'utf8'));
    assert.equal(fact.reapable_worktrees, 0);
    assert.ok(!fs.existsSync(cacheFile) || JSON.parse(fs.readFileSync(cacheFile, 'utf8')).report.partial === undefined, 'the cache never holds a partial');
  } finally { ctx.cleanup(); }
});

test('D3 residue: a failing scan keeps the previous file and logs one line', async () => {
  const ctx = residueFixture();
  try {
    const { pub, logs } = publisherOf(ctx);
    assert.equal(await pub.publish({ nowMs: ctx.now }), true);
    const before = fs.readFileSync(pub.file, 'utf8');
    // A DIFFERENT repo: the failing publisher must not be satisfied by the shared cache of the first repo
    // (the cache is per git-common-dir), so its spawn really runs and really fails.
    const other = path.join(ctx.base, 'other-repo');
    fs.mkdirSync(other);
    git(other, 'init', '-q');
    git(other, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
    const bad = publisherOf(ctx, { sweep: path.join(ctx.base, 'no-such-sweep.js'), repo: other });
    assert.equal(await bad.pub.publish({ nowMs: ctx.now + 120000 }), false);
    assert.equal(fs.readFileSync(pub.file, 'utf8'), before, 'previous file untouched');
    assert.equal(bad.logs.length, 1);
    assert.match(bad.logs[0], /residue scan failed/);
    assert.deepEqual(logs, []);
  } finally { ctx.cleanup(); }
});

test('D3 residue: if the main worktree cannot be resolved the publish is skipped (old file kept, one log line)', async () => {
  const ctx = residueFixture();
  try {
    const { pub } = publisherOf(ctx);
    assert.equal(await pub.publish({ nowMs: ctx.now }), true);
    const before = fs.readFileSync(pub.file, 'utf8');
    const bad = publisherOf(ctx, { repo: path.join(ctx.base, 'not-a-repo') });
    assert.equal(await bad.pub.publish({ nowMs: ctx.now + 120000 }), false);
    assert.equal(fs.readFileSync(pub.file, 'utf8'), before);
    assert.equal(bad.logs.length, 1);
    assert.match(bad.logs[0], /cannot resolve the main worktree/);
  } finally { ctx.cleanup(); }
});

test('hp2 residue: three watchers share partial scans for 30 min (at most 8 scans, data never older than 300 s)', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [{ class: 'dirty' }], partial: true, needs_human: [] }));`);
    const scans = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
    const partialFile = path.join(ctx.common, 'autopilot-residue-scan-partial.json');
    const dataAge = (t) => {
      try { return t - JSON.parse(fs.readFileSync(partialFile, 'utf8')).scanned_at; } catch (_e) { return 0; }
    };
    const pubs = [0, 1, 2].map((i) => {
      const runs = path.join(ctx.base, `runs-${i}`);
      fs.mkdirSync(runs, { recursive: true });
      const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, t); fs.renameSync(`${f}.tmp`, f); };
      return createResiduePublisher({ runsDir: runs, key: `seat-${i}`, repo: ctx.repo, writeAtomic, log: () => {}, now: () => ctx.now, sweep: stub, throttleS: 300, maxAgeS: 600 });
    });
    let oldest = 0;
    for (let t = 0; t <= 30 * 60 * 1000; t += 30 * 1000) {
      git(ctx.repo, 'branch', `busy-${t}`);
      oldest = Math.max(oldest, dataAge(t));
      for (const pub of pubs) {
        const p = pub.publish({ nowMs: t });
        if (p) await p;
      }
      oldest = Math.max(oldest, dataAge(t));
    }
    assert.ok(scans() <= 8, `scans ${scans()} (sharing a partial result should stay near one per 300 s)`);
    assert.ok(oldest <= 300000, `oldest data ${oldest} ms`);
    // The watcher that scanned at 0 is not called again. A later watcher reuses the partial and must itself
    // scan when that result hits 300 s. Pinning lastStart to scanned_at is what makes 540 s stay under 300 s.
    fs.writeFileSync(counter, '');
    const lateRuns = path.join(ctx.base, 'runs-late');
    fs.mkdirSync(lateRuns, { recursive: true });
    const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, t); fs.renameSync(`${f}.tmp`, f); };
    const early = createResiduePublisher({ runsDir: path.join(ctx.base, 'runs-early'), key: 'early', repo: ctx.repo, writeAtomic, log: () => {}, now: () => ctx.now, sweep: stub, throttleS: 300, maxAgeS: 600 });
    fs.mkdirSync(path.join(ctx.base, 'runs-early'), { recursive: true });
    const late = createResiduePublisher({ runsDir: lateRuns, key: 'late', repo: ctx.repo, writeAtomic, log: () => {}, now: () => ctx.now, sweep: stub, throttleS: 300, maxAgeS: 600 });
    assert.equal(await early.publish({ nowMs: 0 }), true);
    // The late watcher arrives on a different fingerprint. The interval rule still reuses the partial
    // (value equality is not required). Requiring equal fingerprints here makes this assertion fail.
    git(ctx.repo, 'branch', 'late-window');
    const lateHit = late.publish({ nowMs: 240000 });
    assert.ok(lateHit, 'the late watcher is due');
    await lateHit;
    assert.equal(scans(), 1, 'age 240 s reuses the partial without a second scan');
    assert.ok(240000 - JSON.parse(fs.readFileSync(partialFile, 'utf8')).scanned_at <= 300000);
    const due = late.publish({ nowMs: 300000 });
    assert.ok(due, 'at 300 s the reuser is due again');
    await due;
    assert.equal(scans(), 2, 'the reuser scans when the shared partial reaches the interval');
    assert.ok(540000 - JSON.parse(fs.readFileSync(partialFile, 'utf8')).scanned_at <= 300000);
    assert.equal(late.publish({ nowMs: 540000 }), null, 'throttled after its own scan');
  } finally { ctx.cleanup(); }
});

test('hp2 residue: a partial result is stored with partial:true and the complete cache bytes stay put', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `const fs = require('fs'); const n = Number(fs.existsSync(${JSON.stringify(counter)}) ? fs.readFileSync(${JSON.stringify(counter)}, 'utf8') : 0) + 1; fs.writeFileSync(${JSON.stringify(counter)}, String(n)); const partial = n > 1; process.stdout.write(JSON.stringify({ worktrees: [], needs_human: [], ...(partial ? { partial: true } : {}) }));`);
    const { pub } = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo, throttleS: 60 });
    const cacheFile = path.join(ctx.common, 'autopilot-residue-scan.json');
    const partialFile = path.join(ctx.common, 'autopilot-residue-scan-partial.json');
    assert.equal(await pub.publish({ nowMs: ctx.now }), true);
    const before = fs.readFileSync(cacheFile);
    git(ctx.repo, 'branch', 'partial-keeps-complete');
    assert.equal(await pub.publish({ nowMs: ctx.now + 61000 }), true);
    assert.deepEqual(fs.readFileSync(cacheFile), before);
    const stored = JSON.parse(fs.readFileSync(partialFile, 'utf8'));
    assert.equal(stored.report.partial, true);
    assert.equal(stored.schema, 'autopilot.residue-scan-cache/1');
  } finally { ctx.cleanup(); }
});

test('hp2 residue: an unchanged complete repo stays within 600 s across two watchers', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [], needs_human: [] }));`);
    const cacheFile = path.join(ctx.common, 'autopilot-residue-scan.json');
    const mkPub = (key) => {
      const runs = path.join(ctx.base, key);
      fs.mkdirSync(runs, { recursive: true });
      const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, t); fs.renameSync(`${f}.tmp`, f); };
      return createResiduePublisher({ runsDir: runs, key, repo: ctx.repo, writeAtomic, log: () => {}, now: () => ctx.now, sweep: stub, throttleS: 300, maxAgeS: 600 });
    };
    const a = mkPub('seat-a');
    const b = mkPub('seat-b');
    const age = (t) => t - JSON.parse(fs.readFileSync(cacheFile, 'utf8')).scanned_at;
    const both = async (t) => {
      const pa = a.publish({ nowMs: t });
      if (pa) await pa;
      const pb = b.publish({ nowMs: t });
      if (pb) await pb;
    };
    await both(0);
    assert.ok(age(420000) <= 600000);
    await both(420000);
    assert.ok(age(600000) <= 600000, `age at 600 s is ${age(600000)}`);
    await both(600000);
    assert.ok(age(720000) <= 600000, `age at 720 s is ${age(720000)}`);
    for (let t = 750000; t <= 30 * 60 * 1000; t += 30000) {
      assert.ok(age(t) <= 600000, `age at ${t} is ${age(t)}`);
      await both(t);
    }
  } finally { ctx.cleanup(); }
});

test('hp2 residue: two watchers due together share one partial scan (the lock waiter reuses it)', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const hold = path.join(ctx.base, 'hold.fifo');
    const entered = path.join(ctx.base, 'entered');
    assert.equal(spawnSync('mkfifo', [hold]).status, 0);
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `const fs = require('fs'); fs.appendFileSync(${JSON.stringify(counter)}, 'x'); fs.writeFileSync(${JSON.stringify(entered)}, '1'); const fd = fs.openSync(${JSON.stringify(hold)}, 'r'); fs.readSync(fd, Buffer.alloc(1), 0, 1, null); fs.closeSync(fd); process.stdout.write(JSON.stringify({ worktrees: [{ class: 'dirty' }], partial: true, needs_human: [] }));`);
    const scans = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
    const mkPub = (key) => {
      const runs = path.join(ctx.base, key);
      fs.mkdirSync(runs, { recursive: true });
      const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, t); fs.renameSync(`${f}.tmp`, f); };
      return createResiduePublisher({ runsDir: runs, key, repo: ctx.repo, writeAtomic, log: () => {}, now: () => ctx.now, sweep: stub, throttleS: 300, maxAgeS: 600 });
    };
    const a = mkPub('seat-a');
    const b = mkPub('seat-b');
    const pa = a.publish({ nowMs: 1_000_000 });
    const waitUntil = (pred) => new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        if (pred()) resolve();
        else if (Date.now() - start > 10000) reject(new Error('timed out waiting'));
        else setImmediate(tick);
      };
      tick();
    });
    await waitUntil(() => fs.existsSync(entered));
    const lockPath = path.join(ctx.common, 'autopilot-residue-scan.json.lock');
    const queued = path.join(ctx.base, 'flock-queued');
    const realFlock = spawnSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).stdout.trim();
    const flockBin = path.join(ctx.base, 'bin');
    fs.mkdirSync(flockBin);
    fs.writeFileSync(path.join(flockBin, 'flock'), `#!/bin/sh
lock="$3"
if [ "$lock" = ${JSON.stringify(lockPath)} ]; then
  : > ${JSON.stringify(queued)}
fi
exec ${JSON.stringify(realFlock)} "$@"
`);
    fs.chmodSync(path.join(flockBin, 'flock'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${flockBin}:${savedPath}`;
    const pb = b.publish({ nowMs: 1_000_000 });
    try {
    await waitUntil(() => fs.existsSync(queued));
    const wf = fs.openSync(hold, 'w');
    fs.writeSync(wf, 'x');
    fs.closeSync(wf);
    assert.equal(await pa, true);
    assert.equal(await pb, true);
    assert.equal(scans(), 1, 'the waiter published the partial the lock holder just wrote');
    const stored = JSON.parse(fs.readFileSync(path.join(ctx.common, 'autopilot-residue-scan-partial.json'), 'utf8'));
    assert.equal(stored.report.partial, true);
    } finally { process.env.PATH = savedPath; }
  } finally { ctx.cleanup(); }
});

test('hp2 residue: after the lock drops, a newer cache file does not move this watcher\'s next scan time', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [{ class: 'dirty' }], partial: true, needs_human: [] }));`);
    const partialFile = path.join(ctx.common, 'autopilot-residue-scan-partial.json');
    const lockPath = path.join(ctx.common, 'autopilot-residue-scan.json.lock');
    const realFlock = spawnSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).stdout.trim();
    const flockBin = path.join(ctx.base, 'bin');
    fs.mkdirSync(flockBin);
    const t0 = 1_000_000;
    const servedAt = t0 - 200000; // older partial the lock child prints
    const replacedAt = t0 - 10000; // newer, still <= nowMs, written only after the lock drops
    const seed = path.join(ctx.base, 'seed-cache.js');
    const rewrite = path.join(ctx.base, 'rewrite-cache.js');
    fs.writeFileSync(seed, `const fs = require('fs'); fs.writeFileSync(process.argv[2], JSON.stringify({ schema: 'autopilot.residue-scan-cache/1', fingerprint: 'seed', scanned_at: ${servedAt}, report: { worktrees: [{ class: 'dirty' }], partial: true, needs_human: [] } }) + '\\n');`);
    fs.writeFileSync(rewrite, `const fs = require('fs'); const p = process.argv[2]; const doc = JSON.parse(fs.readFileSync(p, 'utf8')); doc.scanned_at = ${replacedAt}; doc.report = { worktrees: [{ class: 'live' }], partial: true, needs_human: [] }; fs.writeFileSync(p, JSON.stringify(doc) + '\\n');`);
    fs.writeFileSync(path.join(flockBin, 'flock'), `#!/bin/sh
lock="$3"
if [ "$lock" = ${JSON.stringify(lockPath)} ]; then
  if [ ! -f ${JSON.stringify(partialFile)} ]; then node ${JSON.stringify(seed)} ${JSON.stringify(partialFile)}; fi
  ${JSON.stringify(realFlock)} "$@"
  rc=$?
  if [ -f ${JSON.stringify(partialFile)} ]; then node ${JSON.stringify(rewrite)} ${JSON.stringify(partialFile)}; fi
  exit $rc
fi
exec ${JSON.stringify(realFlock)} "$@"
`);
    fs.chmodSync(path.join(flockBin, 'flock'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${flockBin}:${savedPath}`;
    try {
      const runs = path.join(ctx.base, 'seat-a');
      fs.mkdirSync(runs, { recursive: true });
      const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, t); fs.renameSync(`${f}.tmp`, f); };
      const a = createResiduePublisher({ runsDir: runs, key: 'seat-a', repo: ctx.repo, writeAtomic, log: () => {}, now: () => ctx.now, sweep: stub, throttleS: 300, maxAgeS: 600 });
      assert.equal(await a.publish({ nowMs: t0 }), true);
      assert.equal(JSON.parse(fs.readFileSync(a.file, 'utf8')).by_class.dirty, 1, 'published the older partial the lock child printed');
      assert.equal(JSON.parse(fs.readFileSync(partialFile, 'utf8')).scanned_at, replacedAt, 'the file after unlock is the newer partial');
      assert.equal(a.publish({ nowMs: servedAt + 300000 - 1 }), null);
      const next = a.publish({ nowMs: servedAt + 300000 });
      assert.ok(next, 'next scan follows the report this watcher received, not the file written after unlock');
      await next;
      // Red if publish() re-reads the cache after the lock drops: servedAt+300000 is still inside the replaced file's interval, so next is null. AssertionError: next scan follows the report this watcher received, not the file written after unlock
    } finally { process.env.PATH = savedPath; }
  } finally { ctx.cleanup(); }
});

test('hp2 residue: a bad partial file, a bad schema, and a future scanned_at each scan once with no error', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [{ class: 'dirty' }], needs_human: [] }));`);
    const partialFile = path.join(ctx.common, 'autopilot-residue-scan-partial.json');
    const cacheFile = path.join(ctx.common, 'autopilot-residue-scan.json');
    const scans = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
    const cases = [
      '{not json',
      JSON.stringify({ schema: 'nope', scanned_at: 1, report: { worktrees: [] } }),
      JSON.stringify({ schema: 'autopilot.residue-scan-cache/1', fingerprint: 'x', scanned_at: 9_000_000, report: { worktrees: [{ class: 'clean-integrated' }] } }),
      JSON.stringify({ schema: 'autopilot.residue-scan-cache/1', fingerprint: 12, scanned_at: 999_000, report: { worktrees: [{ class: 'clean-integrated' }] } }),
    ];
    let n = 0;
    for (const body of cases) {
      fs.rmSync(cacheFile, { force: true });
      fs.rmSync(partialFile, { force: true });
      fs.writeFileSync(partialFile, body);
      const runs = path.join(ctx.base, `bad-${n}`);
      fs.mkdirSync(runs, { recursive: true });
      const { pub, logs } = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo, throttleS: 300, runsDir: runs, key: `bad-${n}` });
      assert.equal(await pub.publish({ nowMs: 1_000_000 }), true);
      n += 1;
      assert.equal(scans(), n);
      assert.equal(JSON.parse(fs.readFileSync(pub.file, 'utf8')).by_class.dirty, 1);
      assert.deepEqual(logs, []);
    }
  } finally { ctx.cleanup(); }
});

function watcherWithSweep(sweep) {
  const residue = require('../src/status/residue');
  const watchPath = require.resolve('../src/status/runs-watch');
  const orig = residue.createResiduePublisher;
  residue.createResiduePublisher = (opts) => orig({ ...opts, sweep });
  delete require.cache[watchPath];
  const { createWatcher } = require(watchPath);
  residue.createResiduePublisher = orig;
  return createWatcher;
}

test('hp2 residue: the watcher passes scan_interval_s (120 s scans at 121 s and not at 119 s)', async () => {
  const seats = [];
  try {
    const scans = (counter) => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
    const waitFor = async (counter, n) => {
      const deadline = Date.now() + 10000;
      while (scans(counter) < n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.equal(scans(counter), n);
    };
    for (const label of ['seat-a', 'seat-b']) {
      const ctx = mk();
      seats.push(ctx);
      fs.writeFileSync(path.join(ctx.env.HOME, '.autopilot', 'config.json'), JSON.stringify({ residue: { scan_interval_s: 120 } }));
      assert.equal(loadResidueConfig({ env: ctx.env, home: ctx.env.HOME }).scan_interval_s, 120);
      const counter = path.join(ctx.base, 'scans.count');
      const stub = `${counter}.js`;
      fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [], partial: true, needs_human: [] }));`);
      const createWatcherSwept = watcherWithSweep(stub);
      ctx.now = 0;
      const w = createWatcherSwept({ key: ctx.scope.project_key, env: ctx.env, cwd: ctx.repo, collect: () => [], now: () => ctx.now, render: null });
      ctx.tick(w);
      await waitFor(counter, 1);
      ctx.now = 119000;
      ctx.tick(w);
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(scans(counter), 1, `${label}: 119 s is still inside the 120 s interval`);
      ctx.now = 121000;
      ctx.tick(w);
      await waitFor(counter, 2);
      const fact = path.join(ctx.live, 'runs', `${ctx.scope.project_key}.residue.json`);
      assert.ok(fs.existsSync(fact), `${label} publishes into its own live dir`);
      ctx.fact = fact;
      ctx.label = label;
    }
    assert.notEqual(path.resolve(seats[0].live), path.resolve(seats[1].live));
    assert.notEqual(path.resolve(seats[0].fact), path.resolve(seats[1].fact));
    // Red if runs-watch.js drops `throttleS: loadResidueConfig({ env }).scan_interval_s`: the publisher keeps the 1800 s default, so the 121 s tick does not scan. AssertionError: Expected values to be strictly equal: 1 !== 2
  } finally { for (const ctx of seats) ctx.cleanup(); }
});

test('hp2 residue: the lock waiter publishes a cache report larger than 1 MiB whole', async () => {
  const ctx = mk();
  try {
    const rows = [];
    let reportJson = '';
    do {
      rows.push({ class: 'dirty', path: `wt-${rows.length}-${'x'.repeat(180)}` });
      reportJson = JSON.stringify({ worktrees: rows, partial: true, needs_human: [], tail: 'END-MARKER-hp2c' });
    } while (Buffer.byteLength(reportJson) <= 1024 * 1024);
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [{ class: 'dirty', path: 'fallback' }], partial: true, needs_human: [] }));`);
    const partialFile = path.join(ctx.common, 'autopilot-residue-scan-partial.json');
    const lockPath = path.join(ctx.common, 'autopilot-residue-scan.json.lock');
    const t0 = 1_000_000;
    const big = { schema: 'autopilot.residue-scan-cache/1', fingerprint: 'big', scanned_at: t0 - 1000, report: JSON.parse(reportJson) };
    const bigFile = path.join(ctx.base, 'big.json');
    fs.writeFileSync(bigFile, JSON.stringify(big));
    const seed = path.join(ctx.base, 'seed-big.js');
    fs.writeFileSync(seed, `require('fs').copyFileSync(process.argv[2], process.argv[3]);`);
    const realFlock = spawnSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).stdout.trim();
    const flockBin = path.join(ctx.base, 'bin');
    fs.mkdirSync(flockBin);
    fs.writeFileSync(path.join(flockBin, 'flock'), `#!/bin/sh
lock="$3"
if [ "$lock" = ${JSON.stringify(lockPath)} ]; then
  if [ ! -f ${JSON.stringify(partialFile)} ]; then node ${JSON.stringify(seed)} ${JSON.stringify(bigFile)} ${JSON.stringify(partialFile)}; fi
  exec ${JSON.stringify(realFlock)} "$@"
fi
exec ${JSON.stringify(realFlock)} "$@"
`);
    fs.chmodSync(path.join(flockBin, 'flock'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${flockBin}:${savedPath}`;
    try {
      const runs = path.join(ctx.base, 'seat-wait');
      fs.mkdirSync(runs, { recursive: true });
      const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, t); fs.renameSync(`${f}.tmp`, f); };
      const waiter = createResiduePublisher({ runsDir: runs, key: 'seat-wait', repo: ctx.repo, writeAtomic, log: () => {}, now: () => ctx.now, sweep: stub, throttleS: 300, maxAgeS: 600 });
      assert.equal(await waiter.publish({ nowMs: t0 }), true);
      const fact = JSON.parse(fs.readFileSync(waiter.file, 'utf8'));
      assert.equal(fact.by_class.dirty, rows.length);
      assert.equal(Buffer.byteLength(reportJson) > 1024 * 1024, true);
      assert.equal(fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0, 0, 'the waiter published the cache and did not scan');
      // Red if SCAN_LOCK_PROGRAM process.exit runs before stdout drains: the pipe cuts the report, adopt fails, and the fallback scan publishes one dirty row. AssertionError: Expected values to be strictly equal: <rows.length> !== 1
    } finally { process.env.PATH = savedPath; }
  } finally { ctx.cleanup(); }
});

test('hp2 residue: bad JSON from the lock child falls back to a local scan and still publishes', async () => {
  const ctx = mk();
  try {
    const counter = path.join(ctx.base, 'scans.count');
    const stub = path.join(ctx.base, 'sweep-stub.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(JSON.stringify({ worktrees: [{ class: 'dirty' }], partial: true, needs_human: [] }));`);
    const lockPath = path.join(ctx.common, 'autopilot-residue-scan.json.lock');
    const realFlock = spawnSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).stdout.trim();
    const flockBin = path.join(ctx.base, 'bin');
    fs.mkdirSync(flockBin);
    fs.writeFileSync(path.join(flockBin, 'flock'), `#!/bin/sh
lock="$3"
if [ "$lock" = ${JSON.stringify(lockPath)} ]; then
  printf '%s' '{not-json'
  exit 0
fi
exec ${JSON.stringify(realFlock)} "$@"
`);
    fs.chmodSync(path.join(flockBin, 'flock'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${flockBin}:${savedPath}`;
    try {
      const { pub } = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo, throttleS: 300 });
      assert.equal(await pub.publish({ nowMs: 1_000_000 }), true);
      assert.equal(fs.readFileSync(counter, 'utf8').length, 1, 'bad lock JSON fell back to one local scan');
      assert.equal(JSON.parse(fs.readFileSync(pub.file, 'utf8')).by_class.dirty, 1);
      // Red if adoptLocked returns false on a JSON parse error: publish stops and the local scan never runs. AssertionError: Expected values to be strictly equal: false !== true
    } finally { process.env.PATH = savedPath; }
  } finally { ctx.cleanup(); }
});

test('D3 residue: the watcher tick spawns the scan off the tick and publishes the file', async () => {
  const ctx = residueFixture();
  try {
    const w = ctx.watcher();
    ctx.tick(w);
    assert.equal(ctx.sidecar('residue'), null, 'the tick itself did not wait for the scan');
    const file = path.join(ctx.live, 'runs', `${ctx.scope.project_key}.residue.json`);
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(file) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).reapable_worktrees, 1);
  } finally { ctx.cleanup(); }
});

// ---- D4 ----------------------------------------------------------------------------------------------------------------
function writeMarker(ctx, sid, o) {
  const m = {
    session_id: sid, level: 'l4', repo_root: ctx.repo, started_at: iso(ctx.now - 60000), expires_at: iso(ctx.now + 3600000),
    repo_identity: ctx.scope.repo_identity, project_key: ctx.scope.project_key, root_run_id: null, ...o,
  };
  fs.writeFileSync(path.join(ctx.env.AUTOPILOT_SESSION_MODE_DIR, `${sid}.json`), JSON.stringify(m));
  return m;
}
const stageFile = (ctx, sid) => path.join(ctx.live, 'stage', `${sid}.json`);
function cliNodes(args) {
  const r = spawnSync('node', [path.join(REPO_ROOT, 'scripts', 'stage-graph.js'), 'nodes', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('D4 stage walk file equals `stage-graph.js nodes` for the marker; unchanged marker -> no rewrite', () => {
  const ctx = mk();
  try {
    writeMarker(ctx, 'sid-a', { size: 'M', bug: true, urgent: true, high_risk: false, stage: 'implement', stage_set_at: iso(ctx.now - 30000), unit: { kind: 'deliverable', index: 2, total: 3, label: 'two' } });
    writeMarker(ctx, 'sid-b', { size: 'S', stage: 'plan', stage_set_at: iso(ctx.now - 1000) });
    writeMarker(ctx, 'sid-nosize', {});
    const w = ctx.watcher();
    ctx.tick(w);
    const a = JSON.parse(fs.readFileSync(stageFile(ctx, 'sid-a'), 'utf8'));
    const want = cliNodes(['--size', 'M', '--bug', '--urgent', '--units', '3']);
    assert.equal(a.schema, 'autopilot.stage-walk/1');
    assert.equal(validateJsonSchema(schemaOf('stage-walk.schema.json'), a).valid, true, 'stage walk validates against stage-walk.schema.json');
    for (const k of ['nodes', 'walk', 'entry', 'terminal', 'unit_kind']) assert.deepEqual(a[k], want[k], k);
    assert.deepEqual({ sid: a.sid, size: a.size, urgent: a.urgent, bug: a.bug, high_risk: a.high_risk, units: a.units, current: a.current }, { sid: 'sid-a', size: 'M', urgent: true, bug: true, high_risk: false, units: 3, current: 'implement' });
    assert.equal(a.stage_set_at, iso(ctx.now - 30000));
    assert.equal(a.at, iso(ctx.now));
    const b = JSON.parse(fs.readFileSync(stageFile(ctx, 'sid-b'), 'utf8'));
    assert.equal(b.units, null);
    assert.equal(validateJsonSchema(schemaOf('stage-walk.schema.json'), b).valid, true, 'unit-less walk validates too (units null)');
    assert.deepEqual(b.walk, cliNodes(['--size', 'S']).walk);
    assert.equal(fs.existsSync(stageFile(ctx, 'sid-nosize')), false, 'a marker without size has no walk');
    // unchanged marker -> no rewrite (at stays)
    const mtime = fs.statSync(stageFile(ctx, 'sid-a')).mtimeMs;
    ctx.now += 15000;
    ctx.tick(w);
    assert.equal(fs.statSync(stageFile(ctx, 'sid-a')).mtimeMs, mtime);
    assert.equal(JSON.parse(fs.readFileSync(stageFile(ctx, 'sid-a'), 'utf8')).at, iso(NOW));
    // a stage change rewrites; a vanished file is restored
    writeMarker(ctx, 'sid-a', { size: 'M', bug: true, urgent: true, high_risk: false, stage: 'verify', stage_set_at: iso(ctx.now), unit: { kind: 'deliverable', index: 2, total: 3, label: 'two' } });
    ctx.now += 15000;
    ctx.tick(w);
    const a2 = JSON.parse(fs.readFileSync(stageFile(ctx, 'sid-a'), 'utf8'));
    assert.equal(a2.current, 'verify');
    assert.equal(a2.at, iso(ctx.now));
    fs.rmSync(stageFile(ctx, 'sid-b'));
    ctx.now += 15000;
    ctx.tick(w);
    assert.ok(fs.existsSync(stageFile(ctx, 'sid-b')));
  } finally { ctx.cleanup(); }
});

test('D4 a new task_seq resets the published walk: no carry-over of the previous task, task_seq published and schema-valid', () => {
  const ctx = mk();
  try {
    const unit = { kind: 'phase', index: 3, total: 3, label: 'ship' };
    writeMarker(ctx, 'sid-t', { size: 'L', stage: 'qc-gate', stage_set_at: iso(ctx.now - 5000), unit, task_seq: 1 });
    const w = ctx.watcher();
    ctx.tick(w);
    const first = JSON.parse(fs.readFileSync(stageFile(ctx, 'sid-t'), 'utf8'));
    assert.equal(first.task_seq, 1);
    assert.equal(first.current, 'qc-gate');
    assert.equal(first.units, 3);
    assert.equal(validateJsonSchema(schemaOf('stage-walk.schema.json'), first).valid, true);
    // same size and flags, stage/unit cleared, task_seq bumped (what `session-mode.js set --new-task --size L` writes)
    writeMarker(ctx, 'sid-t', { size: 'L', task_seq: 2, task_started_at: iso(ctx.now) });
    ctx.now += 15000;
    ctx.tick(w);
    const second = JSON.parse(fs.readFileSync(stageFile(ctx, 'sid-t'), 'utf8'));
    assert.equal(second.task_seq, 2);
    assert.equal(second.current, null, 'previous stage does not carry over');
    assert.equal(second.stage_set_at, null);
    assert.equal(second.units, null, 'previous unit total does not carry over');
    assert.equal(second.at, iso(ctx.now), 'the file was rewritten');
    assert.equal(validateJsonSchema(schemaOf('stage-walk.schema.json'), second).valid, true);
    // task_seq alone moves the signature: identical walk inputs, new seq -> rewrite
    writeMarker(ctx, 'sid-t', { size: 'L', task_seq: 3 });
    ctx.now += 15000;
    ctx.tick(w);
    const third = JSON.parse(fs.readFileSync(stageFile(ctx, 'sid-t'), 'utf8'));
    assert.equal(third.task_seq, 3);
    assert.equal(third.at, iso(ctx.now));
    // a marker without task_seq publishes null
    writeMarker(ctx, 'sid-u', { size: 'S' });
    ctx.now += 15000;
    ctx.tick(w);
    assert.equal(JSON.parse(fs.readFileSync(stageFile(ctx, 'sid-u'), 'utf8')).task_seq, null);
  } finally { ctx.cleanup(); }
});

test('D4 a new-task marker without size removes the previous task stage file', () => {
  const ctx = mk();
  try {
    writeMarker(ctx, 'sid-ns', { size: 'L', stage: 'plan', stage_set_at: iso(ctx.now), task_seq: 1 });
    const w = ctx.watcher();
    ctx.tick(w);
    assert.ok(fs.existsSync(stageFile(ctx, 'sid-ns')));
    writeMarker(ctx, 'sid-ns', { task_seq: 2, task_started_at: iso(ctx.now) });
    ctx.now += 15000;
    ctx.tick(w);
    assert.equal(fs.existsSync(stageFile(ctx, 'sid-ns')), false, 'no stale walk of the previous task');
  } finally { ctx.cleanup(); }
});

test('D4 a marker that disappears takes its own stage file with it', () => {
  const ctx = mk();
  try {
    writeMarker(ctx, 'sid-gone', { size: 'L', stage: 'plan', stage_set_at: iso(ctx.now) });
    const w = ctx.watcher();
    ctx.tick(w);
    assert.ok(fs.existsSync(stageFile(ctx, 'sid-gone')));
    fs.rmSync(path.join(ctx.env.AUTOPILOT_SESSION_MODE_DIR, 'sid-gone.json'));
    ctx.now += 15000;
    ctx.tick(w);
    assert.equal(fs.existsSync(stageFile(ctx, 'sid-gone')), false);
  } finally { ctx.cleanup(); }
});

// ---- follow-up C: host-wide spend history (sparkline source) -----------------------------------------------------------------
const { createSpendHistoryPublisher, SAMPLE_EVERY_S, KEEP_MS, MAX_SAMPLES } = require('../src/status/spend-history');
const spendHistoryOf = (ctx) => { const f = path.join(ctx.live, 'runs', 'spend-history.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; };

test('C spend history: the first tick samples host_today_brain_usd into <live>/runs/spend-history.json (host-wide file, schema-valid)', () => {
  const ctx = mk();
  try {
    writeCosts(ctx, [{ model: 'claude-fable-5-1', cost_usd: 12.3456 }]);
    ctx.tick(ctx.watcher());
    const h = spendHistoryOf(ctx);
    assert.equal(h.schema, 'autopilot.spend-history/1');
    assert.deepEqual(h.samples, [{ at: iso(ctx.now), usd: 12.35 }]);
    assert.equal(validateJsonSchema(schemaOf('spend-history.schema.json'), h).valid, true);
    assert.equal(fs.existsSync(path.join(ctx.live, 'runs', `${ctx.scope.project_key}.spend-history.json`)), false, 'one host file, not one per project');
  } finally { ctx.cleanup(); }
});

test('C spend history: at most one sample per 15 minutes, however many ticks (and a second watcher reads the throttle from the file)', () => {
  const ctx = mk();
  try {
    writeCosts(ctx, [{ model: 'claude-fable-5-1', cost_usd: 5 }]);
    const w = ctx.watcher();
    ctx.tick(w);
    for (let i = 0; i < 20; i++) { ctx.now += 40 * 1000; ctx.tick(w); } // ~13 minutes of 40 s ticks
    assert.equal(spendHistoryOf(ctx).samples.length, 1);
    ctx.now += 2 * 60 * 1000; // 15 min 20 s after the first
    ctx.tick(ctx.watcher()); // a different watcher instance: the throttle is the file's last sample
    assert.equal(spendHistoryOf(ctx).samples.length, 2);
    ctx.now += (SAMPLE_EVERY_S - 1) * 1000;
    ctx.tick(w);
    assert.equal(spendHistoryOf(ctx).samples.length, 2, 'one second short of 15 minutes: no sample');
    ctx.now += 2000;
    ctx.tick(w);
    assert.equal(spendHistoryOf(ctx).samples.length, 3);
  } finally { ctx.cleanup(); }
});

test('C spend history: no costs file (null spend) adds no sample and creates no file; an unreadable history is started afresh', () => {
  const ctx = mk();
  try {
    ctx.tick(ctx.watcher());
    assert.equal(spendHistoryOf(ctx), null, 'null is not 0: nothing is recorded');
    writeCosts(ctx, [{ model: 'claude-fable-5-1', cost_usd: 1 }]);
    fs.mkdirSync(path.join(ctx.live, 'runs'), { recursive: true });
    fs.writeFileSync(path.join(ctx.live, 'runs', 'spend-history.json'), '{not json');
    ctx.now += 1000;
    ctx.tick(ctx.watcher());
    assert.equal(spendHistoryOf(ctx).samples.length, 1);
  } finally { ctx.cleanup(); }
});

test('C spend history: samples older than 48 hours are dropped, the rest kept in order; the count is capped; the write leaves no tmp file', () => {
  const live = fs.mkdtempSync(path.join('/dev/shm', 'autopilot-test-sh-'));
  try {
    const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', t); fs.renameSync(f + '.tmp', f); };
    const pub = createSpendHistoryPublisher({ live, writeAtomic });
    const t0 = Date.parse('2026-10-10T00:00:00.000Z');
    assert.equal(pub.publish({ nowMs: t0, usd: 1 }), true);
    assert.equal(pub.publish({ nowMs: t0 + 20 * 60 * 1000, usd: 2 }), true);
    assert.equal(pub.publish({ nowMs: t0 + KEEP_MS + 30 * 60 * 1000, usd: 3 }), true);
    let h = JSON.parse(fs.readFileSync(pub.file, 'utf8'));
    assert.deepEqual(h.samples.map((s) => s.usd), [3], 'both earlier samples are > 48 h old');
    assert.equal(pub.publish({ nowMs: t0 + KEEP_MS + 25 * 60 * 1000, usd: 9 }), false, 'a clock that went backwards adds nothing');
    assert.ok(h.samples.length >= 1);
    assert.deepEqual(fs.readdirSync(path.join(live, 'runs')), ['spend-history.json']);
    const t = t0 + KEEP_MS + 2 * 3600 * 1000;
    assert.equal(pub.publish({ nowMs: t, usd: -1 }), false);
    assert.equal(pub.publish({ nowMs: t, usd: NaN }), false);
  } finally { fs.rmSync(live, { recursive: true, force: true }); }
});

test('C spend history: a history above MAX_SAMPLES is cut to the newest MAX_SAMPLES on the next write', () => {
  const live = fs.mkdtempSync(path.join('/dev/shm', 'autopilot-test-shcap-'));
  try {
    const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
    const pub = createSpendHistoryPublisher({ live, writeAtomic });
    const now = Date.parse('2026-10-10T12:00:00.000Z');
    const n = MAX_SAMPLES + 100; // 500 samples 5 minutes apart: all inside 48 h, so only the cap can cut
    const samples = Array.from({ length: n }, (_, i) => ({ at: iso(now - (n - i + 3) * 5 * 60 * 1000), usd: i }));
    assert.ok(now - Date.parse(samples[0].at) < KEEP_MS);
    fs.mkdirSync(path.join(live, 'runs'), { recursive: true });
    fs.writeFileSync(pub.file, JSON.stringify({ schema: 'autopilot.spend-history/1', updated_at: iso(now), samples }));
    assert.equal(pub.publish({ nowMs: now, usd: 999 }), true);
    const h = JSON.parse(fs.readFileSync(pub.file, 'utf8'));
    assert.equal(h.samples.length, MAX_SAMPLES);
    assert.deepEqual(h.samples[h.samples.length - 1], { at: iso(now), usd: 999 });
    assert.equal(h.samples[0].usd, n - (MAX_SAMPLES - 1), 'the oldest ones were cut, the newest kept');
  } finally { fs.rmSync(live, { recursive: true, force: true }); }
});

test('C spend history: a last sample dated more than 15 minutes in the future is stale: dropped, and sampling resumes', () => {
  const live = fs.mkdtempSync(path.join('/dev/shm', 'autopilot-test-shfut-'));
  try {
    const writeAtomic = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
    const pub = createSpendHistoryPublisher({ live, writeAtomic });
    const now = Date.parse('2026-10-10T12:00:00.000Z');
    fs.mkdirSync(path.join(live, 'runs'), { recursive: true });
    const put = (samples) => fs.writeFileSync(pub.file, JSON.stringify({ schema: 'autopilot.spend-history/1', updated_at: iso(now), samples }));
    put([{ at: iso(now - 3600e3), usd: 1 }, { at: iso(now + 3 * 3600e3), usd: 7 }]);
    assert.equal(pub.publish({ nowMs: now, usd: 2 }), true, 'the future sample did not block sampling');
    assert.deepEqual(JSON.parse(fs.readFileSync(pub.file, 'utf8')).samples.map((s) => s.usd), [1, 2]);
    put([{ at: iso(now - 3600e3), usd: 1 }, { at: iso(now + 10 * 60e3), usd: 7 }]);
    assert.equal(pub.publish({ nowMs: now, usd: 2 }), false, 'within 15 minutes ahead it still throttles');
  } finally { fs.rmSync(live, { recursive: true, force: true }); }
});

test('C spend history: a write failure is logged once and the tick survives', () => {
  const logs = [];
  const pub = createSpendHistoryPublisher({ live: '/nonexistent-live', writeAtomic: () => { throw new Error('EROFS'); }, log: (m) => logs.push(m) });
  assert.equal(pub.publish({ nowMs: Date.now(), usd: 4 }), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /EROFS/);
});

// ---- scan frequency: 30 min interval, 5 min retry, 60 min complete-cache cap, `at` = when the scan finished ----------------
const MIN_MS = 60000;
// A publisher with the default interval over a stub sweep; `mode` is complete | partial | fail, read at each spawn.
function intervalFixture(extra = {}) {
  const ctx = mk();
  const counter = path.join(ctx.base, 'scans.count');
  const mode = path.join(ctx.base, 'mode');
  const stub = path.join(ctx.base, 'sweep-stub.js');
  fs.writeFileSync(mode, 'complete');
  fs.writeFileSync(stub, `const fs = require('fs'); fs.appendFileSync(${JSON.stringify(counter)}, 'x'); const m = fs.readFileSync(${JSON.stringify(mode)}, 'utf8'); if (m === 'fail') process.exit(1); process.stdout.write(JSON.stringify({ worktrees: [], needs_human: [], ...(m === 'partial' ? { partial: true } : {}) }));`);
  const { pub } = publisherOf(ctx, { sweep: stub, repo: () => ctx.repo, throttleS: undefined, ...extra });
  const t0 = ctx.now;
  return {
    ctx, pub,
    set: (m) => fs.writeFileSync(mode, m),
    scans: () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0),
    at: (min) => { const p = pub.publish({ nowMs: t0 + min * MIN_MS }); return p; },
    age: () => Date.parse(JSON.parse(fs.readFileSync(pub.file, 'utf8')).at) - t0,
  };
}

test('residue interval: a changed repo is not rescanned inside 30 minutes, and is just after', async () => {
  const f = intervalFixture();
  try {
    assert.equal(await f.at(0), true);
    git(f.ctx.repo, 'branch', 'changed');
    assert.equal(f.at(29.9), null);
    assert.equal(await f.at(30.1), true);
    assert.equal(f.scans(), 2);
  } finally { f.ctx.cleanup(); }
});

for (const how of ['fail', 'partial']) {
  test(`residue interval: after a ${how} scan the retry is 5 minutes, not 30`, async () => {
    const f = intervalFixture();
    try {
      f.set(how);
      assert.equal(await f.at(0), how === 'partial');
      assert.equal(f.at(4.9), null, 'not before 5 minutes');
      f.set('complete');
      const before = f.scans(); // a failed attempt spawns twice: under the lock, then in-process
      assert.equal(await f.at(5.1), true);
      assert.equal(f.scans(), before + 1);
      assert.equal(f.at(34), null, 'a success goes back to the whole interval');
    } finally { f.ctx.cleanup(); }
  });
}

test('residue interval: an unchanged repo is scanned at most once an hour, and `at` stays the time that scan finished', async () => {
  const f = intervalFixture();
  try {
    assert.equal(await f.at(0), true);
    const first = f.age();
    assert.ok(first >= 0 && first < MIN_MS, `at is the scan's end: ${first}`);
    assert.equal(await f.at(30.1), true);
    assert.equal(f.scans(), 1, 'served from the complete file');
    assert.equal(f.age(), first, 'republishing does not move `at`');
    assert.equal(f.at(59), null);
    assert.equal(await f.at(60.1), true);
    assert.equal(f.scans(), 2);
    assert.ok(f.age() >= 60 * MIN_MS);
  } finally { f.ctx.cleanup(); }
});

test('residue interval: a configured interval longer than the default still wins, and failure still retries at 5 minutes', async () => {
  const f = intervalFixture({ throttleS: 7200 });
  try {
    assert.equal(await f.at(0), true);
    git(f.ctx.repo, 'branch', 'changed');
    await f.at(119); // the hourly cap lets it read the shared file again, not scan
    assert.equal(f.scans(), 1);
    f.set('fail');
    assert.equal(await f.at(121), false);
    assert.equal(f.at(125), null);
    assert.ok(f.at(126.1));
  } finally { f.ctx.cleanup(); }
});
