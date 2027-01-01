'use strict';
require('./lib/test-tmp').isolateTmp('asr-');
// Parity and cache checks for native/ap-scan against repo-residue-sweep.js scan --json.
// Time fields may differ by a hundredth of a day; everything else is compared as text.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SWEEP = path.join(ROOT, 'scripts', 'repo-residue-sweep.js');
// Cargo target under the big-tmp root (scripts/lib/big-tmp.js), never on the repo's disk.
// The resolved path is printed only in the skip hint below; nothing host-specific is hardcoded.
const BIG_TMP_TARGET = path.join(require('./lib/big-tmp.js').bigTmpRoot(), 'ap-scan-target');
const BIN = process.env.AP_SCAN || path.join(BIG_TMP_TARGET, 'debug', 'ap-scan');
// A missing binary skips the whole file with the reason printed; it must not turn red.
const BIN_SKIP = fs.existsSync(BIN) ? false
  : `ap-scan binary not found at ${BIN}; build it first: cd native/ap-scan && CARGO_TARGET_DIR=${BIG_TMP_TARGET} cargo build --offline`;
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-scan-parity-'));
const HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(HOME, { recursive: true });
const CFG = path.join(SANDBOX, 'config.json');
fs.writeFileSync(CFG, '{}\n');
const GITCFG = path.join(SANDBOX, 'gitconfig');
fs.writeFileSync(GITCFG, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = develop\n');

function env(extra = {}) {
  const e = {
    ...process.env, HOME, GIT_CONFIG_GLOBAL: GITCFG, GIT_CONFIG_NOSYSTEM: '1',
    AUTOPILOT_CONFIG_FILE: CFG, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  for (const k of Object.keys(e)) {
    if (k.startsWith('AUTOPILOT_RESIDUE_') || k === 'GIT_DIR' || k === 'GIT_WORK_TREE') delete e[k];
  }
  e.AUTOPILOT_RESIDUE_SWEEP = path.join(ROOT, 'scripts', 'repo-residue-sweep.js');
  e.AUTOPILOT_CONFIG_FILE = CFG;
  return { ...e, ...extra };
}
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, env: env(), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(args.join(' ') + '\n' + r.stderr);
  return r.stdout.trim();
}
function sh(cmd, args, cwd, extra) {
  return spawnSync(cmd, args, { cwd, env: env(extra), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function norm(v) {
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = norm(v[k]);
    return o;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v * 100) / 100;
  return v;
}
function scanNode(repo, extra) {
  const r = sh(process.execPath, [SWEEP, 'scan', '--repo', repo, '--json'], repo, extra);
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function scanRust(repo, extra, more = []) {
  const r = sh(BIN, ['residue', '--repo', repo, '--json', ...more], repo, extra);
  return r;
}

test('node and rust scan agree, first and cached', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN), `missing ${BIN}`);
  const repo = path.join(SANDBOX, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  // ancestor worktree
  git(repo, ['branch', 'anc']);
  git(repo, ['worktree', 'add', '-q', '-b', 'anc2', path.join(repo, 'wt-anc'), 'HEAD']);
  // actually anc2 is at HEAD so ancestor. Use wt-anc.
  // dirty
  git(repo, ['worktree', 'add', '-q', '-b', 'dirty', path.join(repo, 'wt-dirty'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-dirty', 'x.txt'), 'x\n');
  // unintegrated
  git(repo, ['worktree', 'add', '-q', '-b', 'uniq', path.join(repo, 'wt-uniq'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-uniq', 'u.txt'), 'u\n');
  git(path.join(repo, 'wt-uniq'), ['add', 'u.txt']);
  git(path.join(repo, 'wt-uniq'), ['commit', '-q', '-m', 'uniq']);
  // missing dir
  git(repo, ['worktree', 'add', '-q', '-b', 'gone', path.join(repo, 'wt-gone'), 'HEAD']);
  fs.rmSync(path.join(repo, 'wt-gone'), { recursive: true, force: true });
  // tampered
  git(repo, ['worktree', 'add', '-q', '-b', 'tamp', path.join(repo, 'wt-tamp'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-tamp', '.git'), 'gitdir: /tmp/not-the-gitdir\n');
  // detached
  git(repo, ['worktree', 'add', '-q', '--detach', path.join(repo, 'wt-det'), 'HEAD']);
  // marker expired / bad / valid on clean ancestor trees
  git(repo, ['worktree', 'add', '-q', '-b', 'mexp', path.join(repo, 'wt-mexp'), 'HEAD']);
  const past = Math.floor(Date.now() / 1000) - 86400 * 30;
  const future = Math.floor(Date.now() / 1000) + 86400 * 30;
  const marker = (branch, exp) => `schema=2\ncreated_at=${past}\nbranch=${branch}\nbase_sha=${base}\nrun_id=run1\nroot_run_id=root1\nloop_id=loop1\nretention_reason=keep_me\nretention_expires_at=${exp}\n`;
  fs.writeFileSync(path.join(repo, 'wt-mexp', '.autopilot-worktree'), marker('mexp', past));
  git(repo, ['worktree', 'add', '-q', '-b', 'mgood', path.join(repo, 'wt-mgood'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-mgood', '.autopilot-worktree'), marker('mgood', future));
  git(repo, ['worktree', 'add', '-q', '-b', 'mbad', path.join(repo, 'wt-mbad'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-mbad', '.autopilot-worktree'), 'nope\n');
  // patch-id: commit on side, cherry-pick onto develop, reset side branch to the original commit only
  git(repo, ['worktree', 'add', '-q', '-b', 'pick', path.join(repo, 'wt-pick'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-pick', 'p.txt'), 'p\n');
  git(path.join(repo, 'wt-pick'), ['add', 'p.txt']);
  git(path.join(repo, 'wt-pick'), ['commit', '-q', '-m', 'pick']);
  const pickSha = git(path.join(repo, 'wt-pick'), ['rev-parse', 'HEAD']);
  // An empty commit keeps the cherry-pick from fast-forwarding onto the same object.
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'between']);
  git(repo, ['cherry-pick', '--no-edit', pickSha]);
  // squash: two commits whose net diff matches one commit on develop
  git(repo, ['worktree', 'add', '-q', '-b', 'sq', path.join(repo, 'wt-sq'), base]);
  fs.writeFileSync(path.join(repo, 'wt-sq', 's.txt'), 's1\n');
  git(path.join(repo, 'wt-sq'), ['add', 's.txt']);
  git(path.join(repo, 'wt-sq'), ['commit', '-q', '-m', 's1']);
  fs.writeFileSync(path.join(repo, 'wt-sq', 's.txt'), 's1\ns2\n');
  git(path.join(repo, 'wt-sq'), ['add', 's.txt']);
  git(path.join(repo, 'wt-sq'), ['commit', '-q', '-m', 's2']);
  const sqTip = git(path.join(repo, 'wt-sq'), ['rev-parse', 'HEAD']);
  git(repo, ['merge', '--squash', sqTip]);
  git(repo, ['commit', '-q', '-m', 'squash']);
  // Revert a distinct cherry-pick. The side branch still has the commit, so the
  // patch matches and then the tip check says the change is gone.
  git(repo, ['worktree', 'add', '-q', '-b', 'revd', path.join(repo, 'wt-rev'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-rev', 'r.txt'), 'r\n');
  git(path.join(repo, 'wt-rev'), ['add', 'r.txt']);
  git(path.join(repo, 'wt-rev'), ['commit', '-q', '-m', 'revme']);
  const revSha = git(path.join(repo, 'wt-rev'), ['rev-parse', 'HEAD']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'between-rev']);
  git(repo, ['cherry-pick', '--no-edit', revSha]);
  git(repo, ['revert', '--no-edit', 'HEAD']);
  // live lock
  git(repo, ['worktree', 'add', '-q', '-b', 'liveb', path.join(repo, 'wt-live'), 'HEAD']);
  const lock = path.join(repo, 'wt-live', '.autopilot-worktree.lock');
  fs.writeFileSync(lock, '');
  const holder = require('child_process').spawn('flock', [lock, 'sleep', '30'], { detached: true, stdio: 'ignore' });
  holder.unref();
  // busy via fake proc
  const proc = path.join(SANDBOX, 'proc');
  fs.mkdirSync(path.join(proc, '7'), { recursive: true });
  fs.symlinkSync(path.join(repo, 'wt-anc'), path.join(proc, '7', 'cwd'));
  fs.writeFileSync(path.join(proc, '7', 'status'), 'Name:\tfake\nState:\tS (sleeping)\nUid:\t0\t0\t0\t0\n');
  // archive ref
  const old = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['update-ref', 'refs/archive/2020-01-15/old', old]);
  // campaign hold: expired marker whose root is an open mission
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const mission = path.join(common, 'autopilot', 'mission');
  fs.mkdirSync(path.join(mission, 'states'), { recursive: true });
  fs.writeFileSync(path.join(mission, 'registry.json'), JSON.stringify({ missions: { abcdef0123456789abcdef01: {} } }));
  fs.writeFileSync(path.join(mission, 'states', 'abcdef0123456789abcdef01.json'), JSON.stringify({ state: 'RUNNING', terminal: false, root_run_id: 'root-held' }));
  git(repo, ['worktree', 'add', '-q', '-b', 'held', path.join(repo, 'wt-held'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-held', '.autopilot-worktree'), `schema=2\ncreated_at=${past}\nbranch=held\nbase_sha=${base}\nrun_id=runH\nroot_run_id=root-held\nloop_id=loop1\nretention_reason=keep_me\nretention_expires_at=${past}\n`);
  // superseded
  git(repo, ['worktree', 'add', '-q', '-b', 'sup', path.join(repo, 'wt-sup'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-sup', '.autopilot-worktree'), `schema=2\ncreated_at=${past}\nbranch=sup\nbase_sha=${base}\nrun_id=runS\nroot_run_id=rootS\nloop_id=loop1\nsuperseded_by=mgood\n`);
  // unverifiable: garbage index
  git(repo, ['worktree', 'add', '-q', '-b', 'unv', path.join(repo, 'wt-unv'), 'HEAD']);
  const gd = git(path.join(repo, 'wt-unv'), ['rev-parse', '--absolute-git-dir']);
  fs.writeFileSync(path.join(gd, 'index'), Buffer.from('not-an-index'));

  // Recent-activity would mark patch-id, squash, and unintegrated tips live. Zero
  // hours leaves those classes visible. Both scanners read the same variable.
  const extra = { AUTOPILOT_RESIDUE_PROC_ROOT: proc, AUTOPILOT_RESIDUE_RECENT_HOURS: '0' };
  const node1 = scanNode(repo, extra);
  const r1 = scanRust(repo, extra);
  assert.strictEqual(r1.status, 0, r1.stderr + r1.stdout);
  const rust1 = JSON.parse(r1.stdout);
  const r2 = scanRust(repo, extra);
  assert.strictEqual(r2.status, 0, r2.stderr);
  const rust2 = JSON.parse(r2.stdout);
  fs.mkdirSync(path.join(ROOT, '.scratch'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, '.scratch', 'node.json'), JSON.stringify(node1));
  fs.writeFileSync(path.join(ROOT, '.scratch', 'rust.json'), JSON.stringify(rust1));
  assert.deepStrictEqual(norm(rust1), norm(node1));
  assert.deepStrictEqual(norm(rust2), norm(node1));
  const brief = (doc) => Object.fromEntries(doc.worktrees.map((w) => {
    const name = path.basename(w.path);
    return [name, [w.class, w.integrated_by || '', w.detached === true ? 'detached' : '', w.reason]];
  }));
  const got = brief(node1);
  const expectClass = {
    'wt-anc': 'busy',
    'wt-dirty': 'dirty',
    'wt-uniq': 'clean-unintegrated',
    'wt-gone': 'missing-dir',
    'wt-tamp': 'tampered',
    'wt-det': 'clean-integrated',
    'wt-mexp': 'clean-integrated',
    'wt-mgood': 'clean-integrated',
    'wt-mbad': 'clean-integrated',
    'wt-pick': 'clean-integrated',
    'wt-sq': 'clean-integrated',
    'wt-rev': 'clean-unintegrated',
    'wt-live': 'live',
    'wt-held': 'clean-integrated',
    'wt-sup': 'clean-integrated',
    'wt-unv': 'unverifiable',
  };
  for (const [name, cls] of Object.entries(expectClass)) {
    assert.strictEqual(got[name] && got[name][0], cls, `${name} ${JSON.stringify(got[name])}`);
  }
  assert.strictEqual(got['wt-pick'][1], 'patch_id', JSON.stringify(got['wt-pick']));
  assert.strictEqual(got['wt-sq'][1], 'patch_id', JSON.stringify(got['wt-sq']));
  assert.ok(String(got['wt-rev'][3]).includes('not integrated'), JSON.stringify(got['wt-rev']));
  assert.strictEqual(got['wt-det'][2], 'detached');
  assert.ok(node1.worktrees.find((w) => w.path.endsWith('/wt-mgood')).marker_valid === true);
  assert.ok(node1.worktrees.find((w) => w.path.endsWith('/wt-mexp')).lease_expired === true);
  assert.ok(node1.worktrees.find((w) => w.path.endsWith('/wt-sup')).superseded_integrated === true
    || /superseded/.test(JSON.stringify(node1.worktrees.find((w) => w.path.endsWith('/wt-sup')))));
  assert.ok(node1.needs_human.some((n) => /campaign|held|archive/.test(JSON.stringify(n))), 'campaign or archive needs_human');
  if (holder.pid) { try { process.kill(holder.pid); } catch { /* gone */ } }
});

// Cache cases. Each comment names the deletion that makes the assertion red.
test('cache follows main, branches, worktrees, deep edits, corrupt files, and a held lock', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN));
  const repo = path.join(SANDBOX, 'cache-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const extra = { AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc') };
  fs.mkdirSync(extra.AUTOPILOT_RESIDUE_PROC_ROOT, { recursive: true });
  git(repo, ['worktree', 'add', '-q', '-b', 'side', path.join(repo, 'wt-side'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-side', 'f.txt'), 'a\n');
  git(path.join(repo, 'wt-side'), ['add', 'f.txt']);
  git(path.join(repo, 'wt-side'), ['commit', '-q', '-m', 'side']);
  const sideSha = git(path.join(repo, 'wt-side'), ['rev-parse', 'HEAD']);

  let rust = JSON.parse(scanRust(repo, extra).stdout);
  let nodeDoc = scanNode(repo, extra);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('wt-side')).class, 'clean-unintegrated');

  // Main advances: the side commit is now an ancestor. Reusing the previous
  // report, or treating a cached "not merged" answer as valid for every base,
  // leaves the class clean-unintegrated.
  git(repo, ['merge', '--ff-only', sideSha]);
  rust = JSON.parse(scanRust(repo, extra).stdout);
  nodeDoc = scanNode(repo, extra);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('wt-side')).class, 'clean-integrated');
  assert.strictEqual(rust.integration_sha, git(repo, ['rev-parse', 'HEAD']));

  // Branch moves: a new commit on the worktree changes HEAD. A status cache
  // that ignores HEAD keeps the previous head and the integrated class.
  fs.writeFileSync(path.join(repo, 'wt-side', 'f.txt'), 'b\n');
  git(path.join(repo, 'wt-side'), ['add', 'f.txt']);
  git(path.join(repo, 'wt-side'), ['commit', '-q', '-m', 'move']);
  const moved = git(path.join(repo, 'wt-side'), ['rev-parse', 'HEAD']);
  rust = JSON.parse(scanRust(repo, extra).stdout);
  nodeDoc = scanNode(repo, extra);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
  const side = rust.worktrees.find((w) => w.path.endsWith('wt-side'));
  assert.strictEqual(side.head, moved);
  assert.strictEqual(side.class, 'clean-unintegrated');

  // Worktree added and removed. Emitting the cached worktree list keeps the
  // deleted path and omits the new one.
  git(repo, ['worktree', 'add', '-q', '-b', 'extra', path.join(repo, 'wt-extra'), 'HEAD']);
  rust = JSON.parse(scanRust(repo, extra).stdout);
  assert.ok(rust.worktrees.some((w) => w.path.endsWith('wt-extra')));
  fs.rmSync(path.join(repo, 'wt-extra'), { recursive: true, force: true });
  rust = JSON.parse(scanRust(repo, extra).stdout);
  nodeDoc = scanNode(repo, extra);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('wt-extra')).class, 'missing-dir');

  // Deep content edit with directory mtimes restored. A fingerprint that only
  // hashes directory mtimes reuses the clean status and stays clean-integrated.
  const deepRoot = path.join(repo, 'wt-side', 'nest', 'deep');
  fs.mkdirSync(deepRoot, { recursive: true });
  fs.writeFileSync(path.join(deepRoot, 'c.txt'), 'one\n');
  git(path.join(repo, 'wt-side'), ['add', 'nest']);
  git(path.join(repo, 'wt-side'), ['commit', '-q', '-m', 'nest']);
  git(repo, ['merge', '--ff-only', 'side']);
  rust = JSON.parse(scanRust(repo, extra).stdout);
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('wt-side')).class, 'clean-integrated');
  const file = path.join(deepRoot, 'c.txt');
  const dirs = [deepRoot, path.join(repo, 'wt-side', 'nest'), path.join(repo, 'wt-side')];
  const stamps = dirs.map((d) => {
    const st = fs.statSync(d);
    return st.mtimeNs != null ? st.mtimeNs.toString() : String(Math.round(st.mtimeMs * 1e6));
  });
  fs.writeFileSync(file, 'two\n');
  const py = `
import os, sys
it = iter(sys.argv[1:])
for p, ns in zip(it, it):
    os.utime(p, ns=(int(ns), int(ns)))
`;
  const restored = spawnSync('python3', ['-c', py, ...dirs.flatMap((d, i) => [d, stamps[i]])], { encoding: 'utf8' });
  assert.strictEqual(restored.status, 0, restored.stderr);
  rust = JSON.parse(scanRust(repo, extra).stdout);
  nodeDoc = scanNode(repo, extra);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('wt-side')).class, 'dirty');

  // A corrupt cache is discarded. Treating it as answers exits 3 or emits a guess.
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  fs.writeFileSync(path.join(common, 'autopilot-ap-scan-cache.json'), '{');
  rust = JSON.parse(scanRust(repo, extra).stdout);
  nodeDoc = scanNode(repo, extra);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));

  // Two scanners: the one that loses the lock prints the existing residue file
  // and does not wait. Removing the non-blocking lock makes this sleep or rescan.
  const planted = {
    scanned_at: 1700000000000,
    report: {
      command: 'scan', repo, integration_ref: 'HEAD', integration_sha: 'abc',
      worktrees: [{ path: '/w/a', class: 'clean-integrated', command: 'rm-a' }, { path: '/w/b', class: 'missing-dir' }],
      branches: [{ branch: 'x', command: 'del-x' }],
      final_panel_seats: [{ seat: 's', decision: 'reap' }],
      summary: { worktrees: { 'clean-integrated': 1, 'missing-dir': 1 } },
      needs_human: [{ kind: 'worktree', path: '/w/a', class: 'clean-integrated', command: 'rm-a' }],
      needs_human_count: 1, needs_human_bytes: 10,
    },
  };
  fs.writeFileSync(path.join(common, 'autopilot-residue-scan.json'), JSON.stringify(planted));
  const holder2 = spawn('flock', [path.join(common, 'autopilot-ap-scan.lock'), 'sleep', '30'], { detached: true, stdio: 'ignore' });
  holder2.unref();
  spawnSync('sleep', ['0.3']);
  const locked = scanRust(repo, extra);
  assert.strictEqual(locked.status, 0, locked.stderr);
  const body = JSON.parse(locked.stdout);
  assert.strictEqual(body.integration_sha, 'abc');
  // The replay is marked old and nothing in it can be acted on or counted as removable.
  assert.strictEqual(body.stale, true);
  assert.ok(body.stale_note.startsWith('這是舊報告'), body.stale_note);
  assert.strictEqual(body.scanned_at, 1700000000000);
  assert.strictEqual(body.command, 'scan');
  const rows = [...body.worktrees, ...body.branches, ...body.final_panel_seats, ...body.needs_human];
  for (const r of rows) {
    assert.ok(r.command === undefined || r.command === null, JSON.stringify(r));
    assert.notStrictEqual(r.decision, 'reap');
    assert.ok(r.class !== 'clean-integrated' && r.class !== 'missing-dir', JSON.stringify(r));
  }
  const fact = require('../src/status/residue').buildResidueFact({ key: 'k', report: body, atMs: 0 });
  assert.strictEqual(fact.reapable_worktrees, 0);
  assert.ok(fact.needs_human.every((e) => e.command === null));
  assert.deepStrictEqual(body.summary, {});
  assert.strictEqual(body.needs_human_bytes, null);
  if (holder2.pid) { try { process.kill(holder2.pid); } catch { /* gone */ } }
});

// Red if a replayed old report is published or stored again as a fresh scan. Needs no binary.
test('the publisher does not adopt a replayed old report', async () => {
  const repo = path.join(SANDBOX, 'stale-pub');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const runsDir = path.join(SANDBOX, 'stale-pub-runs');
  fs.mkdirSync(runsDir);
  const bin = path.join(SANDBOX, 'stale-ap-scan');
  fs.writeFileSync(bin, `#!/bin/sh\necho '{"command":"scan","stale":true,"worktrees":[]}'\n`, { mode: 0o755 });
  const lines = [];
  const prev = process.env.AUTOPILOT_AP_SCAN;
  process.env.AUTOPILOT_AP_SCAN = bin;
  try {
    const { createResiduePublisher } = require('../src/status/residue');
    const pub = createResiduePublisher({ runsDir, repo, key: 'k', log: (l) => lines.push(l) });
    assert.strictEqual(await pub.publish({ nowMs: Date.now() }), false, lines.join('\n'));
  } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_AP_SCAN; else process.env.AUTOPILOT_AP_SCAN = prev;
  }
  assert.deepStrictEqual(fs.readdirSync(runsDir), []);
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  assert.ok(!fs.existsSync(path.join(common, 'autopilot-residue-scan.json')), 'a replay must not refresh the shared file');
});

// The stored integration verdict is used only while everything it was computed from is
// unchanged. Each step would be answered from a stale row if that input left the key.
test('a stored verdict is recomputed when a head or a diff setting changes, and failures are not stored', { skip: BIN_SKIP }, () => {
  const repo = path.join(SANDBOX, 'verdict-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  git(repo, ['worktree', 'add', '-q', '-b', 'side', path.join(repo, 'wt'), 'HEAD']);
  const commit = (cwd, name) => {
    fs.writeFileSync(path.join(cwd, name), `${name}\n`);
    git(cwd, ['add', name]);
    git(cwd, ['commit', '-q', '-m', name]);
  };
  commit(path.join(repo, 'wt'), 'f.txt');
  const extra = { AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-vd') };
  fs.mkdirSync(extra.AUTOPILOT_RESIDUE_PROC_ROOT, { recursive: true });
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const stored = () => JSON.parse(fs.readFileSync(path.join(common, 'autopilot-ap-scan-cache.json'), 'utf8')).verdicts;
  const scan = () => {
    const r = scanRust(repo, extra);
    assert.strictEqual(r.status, 0, r.stderr);
    const doc = JSON.parse(r.stdout);
    assert.deepStrictEqual(norm(doc), norm(scanNode(repo, extra)));
    return doc;
  };
  scan();
  const first = Object.keys(stored());
  assert.ok(first.length >= 1);
  scan();
  assert.deepStrictEqual(Object.keys(stored()), first, 'nothing changed, nothing new');
  // Rows for the side worktree's head against the current main head.
  const sideKeys = () => {
    const tail = ` ${git(path.join(repo, 'wt'), ['rev-parse', 'HEAD'])} ${git(repo, ['rev-parse', 'HEAD'])}`;
    return Object.keys(stored()).filter((k) => k.endsWith(tail));
  };
  const added = (step) => {
    const before = new Set(Object.keys(stored()));
    step();
    scan();
    assert.ok(sideKeys().some((k) => !before.has(k)), 'expected a new verdict key for the side head');
  };
  added(() => commit(repo, 'main.txt'));
  added(() => commit(path.join(repo, 'wt'), 'g.txt'));
  added(() => git(repo, ['config', 'diff.algorithm', 'histogram']));
  added(() => fs.writeFileSync(path.join(common, 'info', 'attributes'), '*.txt -diff\n'));

  // A git failure is never stored.
  commit(repo, 'other.txt');
  const bin = path.join(SANDBOX, 'fake-git-cherry');
  fs.mkdirSync(bin);
  const real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
for a in "$@"; do [ "$a" = cherry ] && exit 1; done
exec ${JSON.stringify(real)} "$@"
`, { mode: 0o755 });
  const broken = scanRust(repo, { ...extra, PATH: `${bin}:${process.env.PATH}` });
  assert.strictEqual(broken.status, 0, broken.stderr);
  assert.deepStrictEqual(sideKeys(), [], 'a failed git call must not leave a stored verdict');
});

// Red if the status proof ignores mode and ctime: chmod leaves size and mtime unchanged,
// so a cached clean result would stay clean-integrated.
test('status cache sees an executable-bit change', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN));
  const repo = path.join(SANDBOX, 'mode-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  fs.writeFileSync(path.join(repo, 'run.sh'), '#!/bin/sh\n');
  git(repo, ['add', 'run.sh']);
  git(repo, ['commit', '-q', '-m', 'base']);
  git(repo, ['worktree', 'add', '-q', '-b', 'side', path.join(repo, 'wt'), 'HEAD']);
  const extra = { AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-mode') };
  fs.mkdirSync(extra.AUTOPILOT_RESIDUE_PROC_ROOT, { recursive: true });
  let rust = JSON.parse(scanRust(repo, extra).stdout);
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('/wt')).class, 'clean-integrated');
  const file = path.join(repo, 'wt', 'run.sh');
  const dirs = [path.join(repo, 'wt')];
  const stamps = [file, ...dirs].map((p) => fs.statSync(p));
  fs.chmodSync(file, 0o755);
  const py = `
import os, sys
it = iter(sys.argv[1:])
for p, sec, nsec in zip(it, it, it):
    os.utime(p, ns=(int(sec) * 10**9 + int(nsec), int(sec) * 10**9 + int(nsec)))
`;
  const pairs = [file, ...dirs].map((p, i) => {
    const st = stamps[i];
    const ns = st.mtimeNs != null ? st.mtimeNs : BigInt(Math.round(st.mtimeMs * 1e6));
    return [p, ns / 1000000000n, ns % 1000000000n];
  });
  const flat = pairs.flatMap(([p, s, n]) => [p, s.toString(), n.toString()]);
  const restored = spawnSync('python3', ['-c', py, ...flat], { encoding: 'utf8' });
  assert.strictEqual(restored.status, 0, restored.stderr);
  rust = JSON.parse(scanRust(repo, extra).stdout);
  const nodeDoc = scanNode(repo, extra);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('/wt')).class, 'dirty');
});

// Red if a linked worktree's HEAD ref in the common dir is not part of the proof:
// the ref file changes and the worktree files do not, and a cached clean status sticks.
test('status cache sees a linked worktree ref in the common dir', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN));
  const repo = path.join(SANDBOX, 'link-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-q', '-m', 'v1']);
  git(repo, ['worktree', 'add', '-q', '-b', 'side', path.join(repo, 'wt'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v2\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-q', '-m', 'v2']);
  const v2 = git(repo, ['rev-parse', 'HEAD']);
  const extra = { AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-link') };
  fs.mkdirSync(extra.AUTOPILOT_RESIDUE_PROC_ROOT, { recursive: true });
  let rust = JSON.parse(scanRust(repo, extra).stdout);
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('/wt')).class, 'clean-integrated');
  git(repo, ['update-ref', 'refs/heads/side', v2]);
  rust = JSON.parse(scanRust(repo, extra).stdout);
  const nodeDoc = scanNode(repo, extra);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('/wt')).class, 'dirty');
});

// Red if a failed reverse-apply (broken temp index) is stored as "change absent".
test('reverse apply git failure is unknowable and is not cached', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN));
  const repo = path.join(SANDBOX, 'apply-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-q', '-b', 'pick', path.join(repo, 'wt'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt', 'p.txt'), 'p\n');
  git(path.join(repo, 'wt'), ['add', 'p.txt']);
  git(path.join(repo, 'wt'), ['commit', '-q', '-m', 'pick']);
  const pick = git(path.join(repo, 'wt'), ['rev-parse', 'HEAD']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'between']);
  git(repo, ['cherry-pick', '--no-edit', pick]);
  const bin = path.join(SANDBOX, 'fake-git-apply');
  fs.mkdirSync(bin);
  const real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
set -e
# ap-scan argv: git -c k -c k -c k -C repo <cmd> ...
cmd=
prev=
for a in "$@"; do
  case "$prev" in
    -c|-C) prev=; continue ;;
  esac
  case "$a" in
    -c|-C) prev=$a; continue ;;
    -*) continue ;;
    *) cmd=$a; break ;;
  esac
done
if [ "$cmd" = read-tree ]; then
  if [ -n "$GIT_INDEX_FILE" ]; then
    printf 'not-an-index' > "$GIT_INDEX_FILE"
    exit 0
  fi
fi
exec ${JSON.stringify(real)} "$@"
`, { mode: 0o755 });
  const extra = {
    AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
    AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-apply'),
    PATH: `${bin}:${process.env.PATH}`,
  };
  fs.mkdirSync(extra.AUTOPILOT_RESIDUE_PROC_ROOT, { recursive: true });
  const broken = scanRust(repo, extra);
  assert.strictEqual(broken.status, 0, broken.stderr + broken.stdout);
  const doc = JSON.parse(broken.stdout);
  const row = doc.worktrees.find((w) => w.path.endsWith('/wt'));
  assert.strictEqual(row.class, 'unverifiable', JSON.stringify(row));
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const cache = JSON.parse(fs.readFileSync(path.join(common, 'autopilot-ap-scan-cache.json'), 'utf8'));
  const present = cache.present || {};
  for (const v of Object.values(present)) {
    assert.notStrictEqual(v, false, 'a git failure must not be stored as change absent');
  }
  const healed = scanRust(repo, { AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: extra.AUTOPILOT_RESIDUE_PROC_ROOT });
  assert.strictEqual(healed.status, 0, healed.stderr);
  const again = JSON.parse(healed.stdout);
  assert.strictEqual(again.worktrees.find((w) => w.path.endsWith('/wt')).class, 'clean-integrated');
  assert.strictEqual(again.worktrees.find((w) => w.path.endsWith('/wt')).integrated_by, 'patch_id');
  assert.ok(base);
});

// Red if a hung child is waited on forever, or if a timed-out scan still publishes cache or JSON.
test('deadline kills a hung git and writes nothing', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN));
  const repo = path.join(SANDBOX, 'hang-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const bin = path.join(SANDBOX, 'fake-git-hang');
  fs.mkdirSync(bin);
  const pidfile = path.join(SANDBOX, 'hang.pid');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
echo $$ > ${JSON.stringify(pidfile)}
sleep 60
`, { mode: 0o755 });
  const r = spawnSync(BIN, ['residue', '--repo', repo, '--json', '--deadline-ms', '700'], {
    cwd: repo,
    env: env({
      PATH: `${bin}:${process.env.PATH}`,
      AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
      AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-hang'),
    }),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.strictEqual(r.status, 4, `stdout=${r.stdout} stderr=${r.stderr}`);
  assert.ok(!String(r.stdout || '').includes('"worktrees"'), r.stdout);
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  assert.ok(!fs.existsSync(path.join(common, 'autopilot-ap-scan-cache.json')));
  const pid = Number(fs.readFileSync(pidfile, 'utf8').trim());
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.strictEqual(alive, false, `hung git ${pid} still running`);
});

// Regression: with the status cache gone, a changed exclusion list shows up on the
// next scan. The exclude file lives in the common git dir, so no worktree stat
// changes — red for any implementation that reuses the last status answer.
test('a changed exclusion list updates the status on the next scan', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN), `missing ${BIN}`);
  const repo = path.join(SANDBOX, 'excl-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  git(repo, ['worktree', 'add', '-q', '-b', 'side', path.join(repo, 'wt'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt', 'x.log'), 'log\n');
  const extra = { AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-excl') };
  fs.mkdirSync(extra.AUTOPILOT_RESIDUE_PROC_ROOT, { recursive: true });
  let rust = JSON.parse(scanRust(repo, extra).stdout);
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('/wt')).class, 'dirty');
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  fs.mkdirSync(path.join(common, 'info'), { recursive: true });
  fs.appendFileSync(path.join(common, 'info', 'exclude'), 'x.log\n');
  rust = JSON.parse(scanRust(repo, extra).stdout);
  const nodeDoc = scanNode(repo, extra);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('/wt')).class, 'clean-integrated');
});

// Regression: one cache row missing its required field discards the whole file, so a
// planted but well-formed wrong answer is recomputed away, not trusted.
test('a cache row missing a field forces a full recompute', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN), `missing ${BIN}`);
  const repo = path.join(SANDBOX, 'cache-field-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  git(repo, ['worktree', 'add', '-q', '-b', 'side', path.join(repo, 'wt'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt', 'f.txt'), 'a\n');
  git(path.join(repo, 'wt'), ['add', 'f.txt']);
  git(path.join(repo, 'wt'), ['commit', '-q', '-m', 'side']);
  const sideSha = git(path.join(repo, 'wt'), ['rev-parse', 'HEAD']);
  const devSha = git(repo, ['rev-parse', 'HEAD']);
  const extra = { AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-cf') };
  fs.mkdirSync(extra.AUTOPILOT_RESIDUE_PROC_ROOT, { recursive: true });
  const first = JSON.parse(scanRust(repo, extra).stdout);
  assert.strictEqual(first.worktrees.find((w) => w.path.endsWith('/wt')).class, 'clean-unintegrated');
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const cachePath = path.join(common, 'autopilot-ap-scan-cache.json');
  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.strictEqual(cache.version, 2, 'cache format version 2');
  // Well-formed but wrong: this pair is not an ancestor. And patch_stable loses its id.
  cache.merged[`${sideSha} ${devSha}`] = { how: 'ancestor' };
  cache.patch_stable[sideSha] = {};
  fs.writeFileSync(cachePath, JSON.stringify(cache));
  const second = JSON.parse(scanRust(repo, extra).stdout);
  const row = second.worktrees.find((w) => w.path.endsWith('/wt'));
  assert.strictEqual(row.class, 'clean-unintegrated', JSON.stringify(row));
  const after = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.strictEqual((after.merged[`${sideSha} ${devSha}`] || {}).how, 'none', 'recomputed verdict replaces the planted one');
});

// Regression: a patch-id process failure is "unknown" (row unverifiable), never a
// stored answer. Red if the failed id is cached or the row reads as not-merged.
test('a failing patch-id is unverifiable and stores nothing', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN), `missing ${BIN}`);
  const repo = path.join(SANDBOX, 'pid-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  git(repo, ['worktree', 'add', '-q', '-b', 'side', path.join(repo, 'wt'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt', 'f.txt'), 'a\n');
  git(path.join(repo, 'wt'), ['add', 'f.txt']);
  git(path.join(repo, 'wt'), ['commit', '-q', '-m', 'side']);
  const bin = path.join(SANDBOX, 'fake-git-pid');
  fs.mkdirSync(bin);
  const real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
set -e
cmd=
prev=
for a in "$@"; do
  case "$prev" in
    -c|-C) prev=; continue ;;
  esac
  case "$a" in
    -c|-C) prev=$a; continue ;;
    -*) continue ;;
    *) cmd=$a; break ;;
  esac
done
if [ "$cmd" = patch-id ]; then
  cat > /dev/null
  echo "patch-id broken" >&2
  exit 1
fi
exec ${JSON.stringify(real)} "$@"
`, { mode: 0o755 });
  const extra = {
    AUTOPILOT_RESIDUE_RECENT_HOURS: '0',
    AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-pid'),
    PATH: `${bin}:${process.env.PATH}`,
  };
  fs.mkdirSync(extra.AUTOPILOT_RESIDUE_PROC_ROOT, { recursive: true });
  const broken = scanRust(repo, extra);
  assert.strictEqual(broken.status, 0, broken.stderr + broken.stdout);
  const doc = JSON.parse(broken.stdout);
  const row = doc.worktrees.find((w) => w.path.endsWith('/wt'));
  assert.strictEqual(row.class, 'unverifiable', JSON.stringify(row));
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const cachePath = path.join(common, 'autopilot-ap-scan-cache.json');
  // Nothing cacheable ran to completion, so the whole file may be absent.
  const cache = fs.existsSync(cachePath) ? JSON.parse(fs.readFileSync(cachePath, 'utf8')) : { patch_stable: {}, patch_verbatim: {} };
  assert.deepStrictEqual(cache.patch_stable, {}, 'no patch id may be stored from a failing run');
  assert.deepStrictEqual(cache.patch_verbatim, {}, 'no patch id may be stored from a failing run');
  const healed = JSON.parse(scanRust(repo, { AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: extra.AUTOPILOT_RESIDUE_PROC_ROOT }).stdout);
  const good = healed.worktrees.find((w) => w.path.endsWith('/wt'));
  assert.strictEqual(good.class, 'clean-unintegrated', JSON.stringify(good));
});

// Regression: the single spawn function owns stdin writes too. A child that never
// reads its stdin must not hang the scan past the deadline: the group is killed and
// the scan exits 4.
test('a child that never reads stdin still ends at the deadline with exit 4', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN), `missing ${BIN}`);
  const repo = path.join(SANDBOX, 'stdin-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  git(repo, ['worktree', 'add', '-q', '-b', 'side', path.join(repo, 'wt'), 'HEAD']);
  // A ~300KB net diff: far larger than the 64KB pipe buffer, so the stdin write blocks.
  const big = Array.from({ length: 6000 }, ( _, i) => `line ${i} ${'x'.repeat(40)}\n`).join('');
  fs.writeFileSync(path.join(repo, 'wt', 'big.txt'), big);
  git(path.join(repo, 'wt'), ['add', 'big.txt']);
  git(path.join(repo, 'wt'), ['commit', '-q', '-m', 'big side']);
  const bin = path.join(SANDBOX, 'fake-git-stdin');
  fs.mkdirSync(bin);
  const pidfile = path.join(SANDBOX, 'stdin.pid');
  const real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
cmd=
prev=
for a in "$@"; do
  case "$prev" in
    -c|-C) prev=; continue ;;
  esac
  case "$a" in
    -c|-C) prev=$a; continue ;;
    -*) continue ;;
    *) cmd=$a; break ;;
  esac
done
if [ "$cmd" = patch-id ]; then
  echo $$ > ${JSON.stringify(pidfile)}
  sleep 60
  exit 0
fi
exec ${JSON.stringify(real)} "$@"
`, { mode: 0o755 });
  const t0 = Date.now();
  const r = spawnSync(BIN, ['residue', '--repo', repo, '--json', '--deadline-ms', '1500'], {
    cwd: repo,
    env: env({ PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-stdin') }),
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.strictEqual(r.status, 4, `status=${r.status} stderr=${r.stderr}`);
  assert.ok(!String(r.stdout || '').includes('"worktrees"'), r.stdout);
  assert.ok(Date.now() - t0 < 15000, 'the deadline path must not wait for the child');
  const pid = Number(fs.readFileSync(pidfile, 'utf8').trim());
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.strictEqual(alive, false, `patch-id child ${pid} still running`);
});

// Regression: non-UTF-8 content flows through the byte pipes, so the verdict matches
// the node scanner. A lossy UTF-8 round trip corrupts patch and apply payloads and
// flips these classes.
test('non-UTF-8 content is judged exactly like the node scanner', { skip: BIN_SKIP }, () => {
  assert.ok(fs.existsSync(BIN), `missing ${BIN}`);
  const repo = path.join(SANDBOX, 'nf8-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  // Binary (NUL + high bytes, base85 in --binary diffs) committed on side, cherry-picked.
  git(repo, ['worktree', 'add', '-q', '-b', 'side', path.join(repo, 'wt'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt', 'blob.bin'), Buffer.from([0x00, 0xff, 0x80, 0xca, 0xfe, 0x0a, 0x31]));
  git(path.join(repo, 'wt'), ['add', 'blob.bin']);
  git(path.join(repo, 'wt'), ['commit', '-q', '-m', 'binary side']);
  const pickSha = git(path.join(repo, 'wt'), ['rev-parse', 'HEAD']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'between']);
  git(repo, ['cherry-pick', '--no-edit', pickSha]);
  // Non-UTF-8 text with a latin-1 name, unique to its branch: the patch-id judge runs
  // on content that survives no lossy conversion unchanged.
  git(repo, ['worktree', 'add', '-q', '-b', 'txt', path.join(repo, 'wt-txt'), 'HEAD']);
  fs.writeFileSync(path.join(repo, 'wt-txt', 'caf\xe9.txt'), 'caf\xe9 menu\n');
  git(path.join(repo, 'wt-txt'), ['add', 'caf\xe9.txt']);
  git(path.join(repo, 'wt-txt'), ['commit', '-q', '-m', 'latin1']);
  const extra = { AUTOPILOT_RESIDUE_RECENT_HOURS: '0', AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-nf8') };
  fs.mkdirSync(extra.AUTOPILOT_RESIDUE_PROC_ROOT, { recursive: true });
  const nodeDoc = scanNode(repo, extra);
  const r = scanRust(repo, extra);
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  const rust = JSON.parse(r.stdout);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('/wt')).class, 'clean-integrated');
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('/wt')).integrated_by, 'patch_id');
  assert.strictEqual(rust.worktrees.find((w) => w.path.endsWith('/wt-txt')).class, 'clean-unintegrated');
});

// Regression: `git worktree list --porcelain -z` (NUL fields). A newline split
// drops the rest of the path, so the scan reports missing-dir or omits the tree.
test('worktree paths with a newline, a quote, and a non-UTF-8 byte stay on the real directory', { skip: BIN_SKIP }, () => {
  const repo = path.join(SANDBOX, 'zpath-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const quote = path.join(repo, 'wt-say"hi"');
  git(repo, ['worktree', 'add', '-q', '--detach', quote, 'HEAD']);
  const nl = path.join(repo, 'wt-nl\nmore');
  const addNl = spawnSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', nl, 'HEAD'], { env: env() });
  assert.strictEqual(addNl.status, 0, addNl.stderr && addNl.stderr.toString());
  const bin = Buffer.concat([Buffer.from(path.join(repo, 'wt-')), Buffer.from([0xff]), Buffer.from('bin')]);
  const addBin = spawnSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', bin, 'HEAD'], { env: env() });
  assert.strictEqual(addBin.status, 0, addBin.stderr && addBin.stderr.toString());
  const extra = { AUTOPILOT_RESIDUE_RECENT_HOURS: '0' };
  const r = scanRust(repo, extra);
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  const doc = JSON.parse(r.stdout);
  const quoteRow = doc.worktrees.find((w) => w.path.includes('wt-say"hi"'));
  assert.ok(quoteRow, JSON.stringify(doc.worktrees.map((w) => w.path)));
  assert.notStrictEqual(quoteRow.class, 'missing-dir');
  assert.ok(fs.existsSync(quoteRow.path));
  const nlRow = doc.worktrees.find((w) => w.path.includes('wt-nl') && w.path.includes('more'));
  assert.ok(nlRow, 'newline path was split');
  assert.notStrictEqual(nlRow.class, 'missing-dir');
  assert.ok(fs.existsSync(nlRow.path));
  const raw = doc.worktrees.find((w) => w.path.includes('wt-') && w.path.includes('\uFFFD') && w.path.includes('bin'));
  assert.ok(raw, 'non-UTF-8 path was not carried through');
  assert.notStrictEqual(raw.class, 'missing-dir');
});

// Red if the reflog time is located by the last '>' of the whole line: a message holding '>' then
// hides the time, and a branch that was just written reads as idle (clean-unintegrated, not live).
test('a reflog message containing ">" still counts as recent activity', { skip: BIN_SKIP }, () => {
  const repo = path.join(SANDBOX, 'arrow-repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  git(repo, ['checkout', '-q', '-b', 'seed']);
  fs.writeFileSync(path.join(repo, 'u.txt'), 'u\n');
  git(repo, ['add', 'u.txt']);
  git(repo, ['commit', '-q', '-m', 'unintegrated']);
  const sha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-q', 'develop']);
  // One-entry branch reflog, written now: the scanners read its first line.
  git(repo, ['update-ref', '--create-reflog', '-m', 'commit: a -> b', 'refs/heads/arrow', sha]);
  const wt = path.join(repo, 'wt-arrow');
  git(repo, ['worktree', 'add', '-q', wt, 'arrow']);
  // Age every other activity stamp so only the branch reflog can say "recent".
  const gd = git(wt, ['rev-parse', '--absolute-git-dir']);
  const old = new Date(Date.now() - 10 * 86400 * 1000);
  const older = new Date(old.getTime() - 86400 * 1000);
  fs.rmSync(path.join(gd, 'logs', 'HEAD'), { force: true });
  fs.utimesSync(path.join(wt, 'u.txt'), older, older);
  git(wt, ['update-index', '--refresh']);
  for (const p of [path.join(gd, 'index'), path.join(gd, 'HEAD'), wt]) fs.utimesSync(p, old, old);
  const extra = { AUTOPILOT_RESIDUE_PROC_ROOT: path.join(SANDBOX, 'empty-proc-arrow') };
  fs.mkdirSync(extra.AUTOPILOT_RESIDUE_PROC_ROOT, { recursive: true });
  const nodeDoc = scanNode(repo, extra);
  const r = scanRust(repo, extra);
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  const rust = JSON.parse(r.stdout);
  const row = (doc) => doc.worktrees.find((w) => w.path.endsWith('/wt-arrow'));
  assert.strictEqual(row(nodeDoc).class, 'live', JSON.stringify(row(nodeDoc)));
  assert.strictEqual(row(rust).class, 'live', JSON.stringify(row(rust)));
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
});

// A worktree on an unintegrated commit whose every activity stamp is ten days old; each case below
// then adds back exactly one signal.
function idleWorktree(name) {
  const repo = path.join(SANDBOX, name);
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  git(repo, ['checkout', '-q', '-b', 'seed']);
  fs.writeFileSync(path.join(repo, 'u.txt'), 'u\n');
  git(repo, ['add', 'u.txt']);
  git(repo, ['commit', '-q', '-m', 'unintegrated']);
  git(repo, ['checkout', '-q', 'develop']);
  const wt = path.join(repo, 'wt-idle');
  git(repo, ['worktree', 'add', '-q', '--detach', wt, 'seed']);
  const gd = git(wt, ['rev-parse', '--absolute-git-dir']);
  const old = new Date(Date.now() - 10 * 86400 * 1000);
  const older = new Date(old.getTime() - 86400 * 1000);
  const headLog = path.join(gd, 'logs', 'HEAD');
  fs.rmSync(headLog, { force: true });
  fs.utimesSync(path.join(wt, 'u.txt'), older, older);
  git(wt, ['update-index', '--refresh']);
  for (const p of [path.join(gd, 'index'), path.join(gd, 'HEAD'), wt]) fs.utimesSync(p, old, old);
  const proc = path.join(SANDBOX, `proc-${name}`);
  fs.mkdirSync(proc, { recursive: true });
  return { repo, wt, headLog, proc, sha: git(wt, ['rev-parse', 'HEAD']), oldUnix: Math.floor(old.getTime() / 1000) };
}
function idleRows(f, extra = {}) {
  const e = { AUTOPILOT_RESIDUE_PROC_ROOT: f.proc, ...extra };
  const nodeDoc = scanNode(f.repo, e);
  const r = scanRust(f.repo, e);
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  const rust = JSON.parse(r.stdout);
  assert.deepStrictEqual(norm(rust), norm(nodeDoc));
  return nodeDoc.worktrees.find((w) => w.path.endsWith('/wt-idle'));
}

// Red if a file holding one invalid byte is dropped whole: the HEAD reflog then gives no stamp and
// the mapped file is not seen.
test('non-UTF-8 bytes in a reflog or in proc maps do not hide activity', { skip: BIN_SKIP }, () => {
  const f = idleWorktree('latin1-repo');
  assert.strictEqual(idleRows(f).class, 'clean-unintegrated', 'control: nothing recent');
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(f.headLog, Buffer.from(`${'0'.repeat(40)} ${f.sha} T <t@e> ${now} +0000\tcommit: caf\xe9\n`, 'latin1'));
  assert.strictEqual(idleRows(f).class, 'live');
  fs.rmSync(f.headLog);
  fs.mkdirSync(path.join(f.proc, '7'));
  fs.symlinkSync(SANDBOX, path.join(f.proc, '7', 'cwd'));
  fs.writeFileSync(path.join(f.proc, '7', 'status'), 'Name:\tfake\nState:\tS (sleeping)\nUid:\t0\t0\t0\t0\n');
  fs.writeFileSync(path.join(f.proc, '7', 'maps'), Buffer.from(`7f00-7f01 r-xp 00000000 08:01 1 ${f.wt}/caf\xe9.so\n`, 'latin1'));
  assert.strictEqual(idleRows(f).class, 'busy');
});

// Red if a reflog line without a TAB is parsed: its old time then replaces the fresh file mtime.
test('a HEAD reflog line without a TAB falls back to the file mtime', { skip: BIN_SKIP }, () => {
  const f = idleWorktree('notab-repo');
  const line = `${'0'.repeat(40)} ${f.sha} T <t@e> ${f.oldUnix} +0000`;
  fs.writeFileSync(f.headLog, `${line}\n`);
  assert.strictEqual(idleRows(f).class, 'live');
  fs.writeFileSync(f.headLog, `${line}\twith message\n`);
  assert.strictEqual(idleRows(f).class, 'clean-unintegrated', 'control: with the TAB the old time is used');
});

// Expected values are what node's recentActivityHours returned for each string.
test('AUTOPILOT_RESIDUE_RECENT_HOURS accepts and rejects the same strings', { skip: BIN_SKIP }, () => {
  const f = idleWorktree('hours-repo');
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(f.headLog, `${'0'.repeat(40)} ${f.sha} T <t@e> ${now} +0000\tcommit: x\n`);
  const cases = [['5', 5], ['5.5', 5.5], ['007', 7], ['0', 0], ['5.', 24], ['.5', 24], ['5e1', 24], ['', 24],
    [' 5', 24], ['5 ', 24], [' 5 ', 24], ['-5', 24], ['+5', 24], ['0x10', 24], ['Infinity', 24], ['NaN', 24], ['5.5.5', 24], ['5\n', 24]];
  for (const [value, hours] of cases) {
    const row = idleRows(f, { AUTOPILOT_RESIDUE_RECENT_HOURS: value });
    if (hours === 0) assert.strictEqual(row.class, 'clean-unintegrated', JSON.stringify(value));
    else assert.ok(row.reason.includes(`recent activity (under ${hours}h)`), `${JSON.stringify(value)}: ${row.reason}`);
  }
});

// gitfile-intact.js takes one "gitdir: " line and at most one CR and one LF after it.
test('a .git file that node rejects does not pass as intact', { skip: BIN_SKIP }, () => {
  const f = idleWorktree('gitfile-repo');
  const file = path.join(f.wt, '.git');
  const line = fs.readFileSync(file, 'utf8').replace(/\n$/, '');
  const old = new Date(f.oldUnix * 1000);
  const put = (tail) => {
    fs.writeFileSync(file, line + tail);
    fs.utimesSync(file, old, old);
    fs.utimesSync(f.wt, old, old);
  };
  for (const tail of ['', '\n', '\r', '\r\n']) {
    put(tail);
    assert.strictEqual(idleRows(f).class, 'clean-unintegrated', JSON.stringify(tail));
  }
  for (const tail of ['\n\n', '\r\r\n', '\n\r']) {
    put(tail);
    assert.notStrictEqual(idleRows(f).class, 'clean-unintegrated', JSON.stringify(tail));
  }
});

// residue-config.js envNum is Number(): the expected side comes from node in the same run.
test('numeric AUTOPILOT_RESIDUE_* values are read as node Number() reads them', { skip: BIN_SKIP }, () => {
  const f = idleWorktree('number-repo');
  git(f.repo, ['update-ref', 'refs/archive/2020-01-15/x', 'seed']);
  const listed = (days) => idleRows(f, { AUTOPILOT_RESIDUE_ARCHIVE_REMIND_DAYS: days }) && JSON.stringify(
    scanNode(f.repo, { AUTOPILOT_RESIDUE_PROC_ROOT: f.proc, AUTOPILOT_RESIDUE_ARCHIVE_REMIND_DAYS: days }).needs_human,
  ).includes('refs/archive/2020-01-15/x');
  for (const v of ['0x100000', ' 100000 ', '\ufeff100000', '\u3000100000', '1e5']) assert.strictEqual(listed(v), false, JSON.stringify(v));
  for (const v of ['', 'infinity', 'inf', 'Infinity', '1e400', '100_000', '\u0085100000', '-0x100000']) assert.strictEqual(listed(v), true, JSON.stringify(v));
});

// The node sweep drops repo-selecting git variables before it runs git.
test('an inherited GIT_DIR or GIT_INDEX_FILE does not redirect the scan', { skip: BIN_SKIP }, () => {
  const f = idleWorktree('gitenv-repo');
  const row = idleRows(f, { GIT_DIR: path.join(SANDBOX, 'no-such-git-dir'), GIT_INDEX_FILE: path.join(SANDBOX, 'no-such-index') });
  assert.strictEqual(row.class, 'clean-unintegrated');
});

// Node normalises a relative argument (path.resolve) before it follows links, even when the file
// is gone. Left unnormalised, "../wt-idle/x" does not look like a path inside the worktree.
test('a relative argument with ".." that names the worktree keeps it busy', { skip: BIN_SKIP }, () => {
  const f = idleWorktree('dotdot-repo');
  const cwd = path.join(f.repo, 'elsewhere');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(f.proc, '7'));
  fs.symlinkSync(cwd, path.join(f.proc, '7', 'cwd'));
  fs.writeFileSync(path.join(f.proc, '7', 'status'), 'Name:\tfake\nState:\tS (sleeping)\nUid:\t0\t0\t0\t0\n');
  fs.writeFileSync(path.join(f.proc, '7', 'cmdline'), 'node\0../wt-idle/gone.js\0');
  assert.strictEqual(idleRows(f).class, 'busy');
});

// Deferred `git status`: only a marked tree with an unexpired lease that cannot be removable
// (not integrated, or recently active) goes without one. Allowed difference from node: the
// class, dirty_lines and reason of exactly those rows (and so the class counts in summary).
// A deferred row also keeps the merge verdict: node leaves `integrated` null on a dirty tree,
// which cannot be told apart from a clean one without the status.
function deferFixture(name) {
  const repo = path.join(SANDBOX, name);
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  const now = Math.floor(Date.now() / 1000);
  const add = (n, { unique = false, dirty = false, lease = null }) => {
    const wt = path.join(repo, `wt-${n}`);
    git(repo, ['worktree', 'add', '-q', '-b', n, wt, base]);
    if (unique) {
      fs.writeFileSync(path.join(wt, `${n}.txt`), 'u\n');
      git(wt, ['add', `${n}.txt`]);
      git(wt, ['commit', '-q', '-m', n]);
    }
    if (dirty) fs.writeFileSync(path.join(wt, 'loose.txt'), 'x\n');
    if (lease !== null) {
      fs.writeFileSync(path.join(wt, '.autopilot-worktree'), `schema=2\ncreated_at=${now - 86400}\nbranch=${n}\nbase_sha=${base}\nrun_id=r\nroot_run_id=root\nloop_id=l\nretention_reason=keep\nretention_expires_at=${now + lease}\n`);
    }
  };
  add('leased-int', { lease: 86400 });
  add('leased-int-dirty', { lease: 86400, dirty: true });
  add('leased-int-busy', { lease: 86400 });
  add('leased-uni', { lease: 86400, unique: true });
  add('leased-uni-dirty', { lease: 86400, unique: true, dirty: true });
  add('expired-uni', { lease: -3600, unique: true });
  add('expired-uni-dirty', { lease: -3600, unique: true, dirty: true });
  add('bare-uni', { unique: true });
  add('bare-uni-dirty', { unique: true, dirty: true });
  add('bare-int', {});
  const proc = path.join(SANDBOX, `${name}-proc`);
  fs.mkdirSync(path.join(proc, '7'), { recursive: true });
  fs.symlinkSync(path.join(repo, 'wt-leased-int-busy'), path.join(proc, '7', 'cwd'));
  fs.writeFileSync(path.join(proc, '7', 'status'), 'Name:\tfake\nState:\tS (sleeping)\nUid:\t0\t0\t0\t0\n');
  const bin = path.join(SANDBOX, `${name}-bin`);
  const log = path.join(SANDBOX, `${name}-git.log`);
  fs.mkdirSync(bin);
  const real = sh('sh', ['-c', 'command -v git'], repo).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const scan = (hours) => {
    const extra = { AUTOPILOT_RESIDUE_PROC_ROOT: proc, AUTOPILOT_RESIDUE_RECENT_HOURS: hours };
    const node = scanNode(repo, extra);
    fs.writeFileSync(log, '');
    const r = scanRust(repo, { ...extra, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    const statuses = fs.readFileSync(log, 'utf8').split('\n').filter((l) => / status( |$)/.test(` ${l}`)).length;
    return { node, rust: JSON.parse(r.stdout), statuses };
  };
  return { scan };
}
const byName = (doc) => Object.fromEntries(doc.worktrees.map((w) => [path.basename(w.path).slice(3), w]));
const removable = (doc) => doc.worktrees.filter((w) => w.class === 'clean-integrated' || w.class === 'missing-dir').map((w) => w.path);
function assertSameExcept(node, rust, deferred) {
  assert.deepStrictEqual(removable(rust), removable(node));
  assert.deepStrictEqual(norm(rust.needs_human), norm(node.needs_human));
  assert.strictEqual(rust.needs_human_bytes, node.needs_human_bytes);
  assert.deepStrictEqual(norm(rust.branches), norm(node.branches));
  const n = byName(node);
  const r = byName(rust);
  assert.deepStrictEqual(Object.keys(r), Object.keys(n));
  for (const k of Object.keys(n)) {
    const a = norm(n[k]);
    const b = norm(r[k]);
    if (deferred.includes(k)) {
      if (n[k].class === 'dirty') {
        assert.strictEqual(b.integrated, false, k);
        delete a.integrated; delete b.integrated;
      }
      for (const f of ['class', 'dirty_lines', 'reason']) { delete a[f]; delete b[f]; }
    }
    assert.deepStrictEqual(b, a, k);
  }
}

test('a row that ran no git status is never removable', { skip: BIN_SKIP }, () => {
  const f = deferFixture('defer-removable');
  const { node, rust, statuses } = f.scan('0');
  assertSameExcept(node, rust, ['leased-uni', 'leased-uni-dirty']);
  const r = byName(rust);
  for (const k of ['leased-uni', 'leased-uni-dirty']) {
    assert.deepStrictEqual([r[k].class, r[k].dirty_lines, r[k].reason], ['unintegrated', null, '未整合，不需要查未提交的檔案'], k);
  }
  for (const w of rust.worktrees) {
    if (w.dirty_lines === null) assert.ok(!removable(rust).includes(w.path), w.path);
  }
  assert.strictEqual(r['leased-int'].class, 'clean-integrated');
  assert.strictEqual(r['leased-int-dirty'].class, 'dirty');
  assert.strictEqual(r['leased-int-busy'].class, 'busy');
  assert.strictEqual(statuses, 8, 'ten worktrees, two decided without git status');
});

test('rows that need a human are not lost when git status is deferred', { skip: BIN_SKIP }, () => {
  const f = deferFixture('defer-needs');
  const { node, rust } = f.scan('0');
  const listed = rust.needs_human.map((e) => path.basename(e.target || e.path || '')).join(' ');
  for (const k of ['expired-uni', 'expired-uni-dirty', 'bare-uni', 'bare-uni-dirty']) {
    assert.ok(listed.includes(`wt-${k}`), `${k} missing from: ${listed}`);
  }
  assert.deepStrictEqual(norm(rust.needs_human), norm(node.needs_human));
  // Default recent-activity window: the leased trees that are integrated elsewhere stay as node
  // has them; the unintegrated ones are live and still ran no status.
  const recent = f.scan('24');
  assertSameExcept(recent.node, recent.rust, ['leased-uni', 'leased-uni-dirty']);
  assert.strictEqual(byName(recent.rust)['leased-uni'].class, 'live');
  assert.strictEqual(byName(recent.rust)['leased-uni-dirty'].dirty_lines, null);
});
