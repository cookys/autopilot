#!/usr/bin/env node
'use strict';
// isolation-exempt: 會起真 bwrap 沙箱再測刪除，隔離裡開不了第二層
require('../../hooks/tests/isolate-self.js');

// safe-delete-registered.test.js — the registered-list mode (Fleet-Task
// 01MAEJYZDRT45WT106MRXJZZ9K): --registered-list/--registration/--task judge
// ── fake fleet ──────────────────────────────────────────────────────────────
// Green case: every leg holds → the tree goes, the branch stays. Red cases:
// each single mismatch keeps the tree and names its reason. Without the three
// arguments the shared rule is untouched (the existing safe-delete.test.js
// suite stays the guard for that).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..');
const SAFE_DELETE = path.join(__dirname, 'safe-delete.js');

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-delete-reg-'));
const HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(HOME, { recursive: true });
const GITCONFIG = path.join(SANDBOX, 'gitconfig');
fs.writeFileSync(GITCONFIG, [
  '[user]',
  '\tname = Registered List Test',
  '\temail = t@t',
  '[protocol "file"]',
  '\tallow = always',
  '',
].join('\n'));

const ENV = { ...process.env };
ENV.HOME = HOME;
ENV.GIT_CONFIG_GLOBAL = GITCONFIG;
ENV.GIT_CONFIG_NOSYSTEM = '1';
ENV.GIT_AUTHOR_DATE = '2020-01-01T00:00:00Z';
ENV.GIT_COMMITTER_DATE = '2020-01-01T00:00:00Z';
// ownerAddress() resolves this seat through `fleet whoami --session <id>`;
// the identity cache is off so every runCli child asks the fake fleet fresh.
ENV.CLAUDE_CODE_SESSION_ID = 'safe-delete-registered-test';
ENV.AUTOPILOT_IDENTITY_CACHE = '0';
// CLI deletes pay the real re-check delay by default; these tests exercise
// the registered-list logic, not the delay (covered in safe-delete.test.js).
ENV.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0';
for (const k of [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS',
  'GIT_ALLOW_PROTOCOL', 'GIT_CEILING_DIRECTORIES', 'XDG_RUNTIME_DIR',
]) delete ENV[k];
for (const k of Object.keys(ENV)) {
  if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete ENV[k];
}

test.after(() => { fs.rmSync(SANDBOX, { recursive: true, force: true }); });

function git(dir, args) {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', '-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...ENV },
    timeout: 30000,
    maxBuffer: 64 << 20,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return (r.stdout || '').trim();
}

function mkdirT(label) {
  return fs.mkdtempSync(path.join(SANDBOX, `${label}-`));
}

// ── fixtures ────────────────────────────────────────────────────────────────

// repo + bare origin (develop pushed). Returns { base, repo, origin }.
function fixture(label) {
  const base = mkdirT(label);
  const origin = path.join(base, 'origin.git');
  const repo = path.join(base, 'repo');
  git(base, ['init', '-q', '--bare', origin]);
  git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/develop']);
  git(base, ['init', '-q', '-b', 'develop', repo]);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored-dir/\n*.log\n');
  git(repo, ['add', '.gitignore']);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  git(repo, ['remote', 'add', 'origin', origin]);
  git(repo, ['push', '-q', '-u', 'origin', 'develop']);
  return { base, repo, origin };
}

// A linked worktree on branch, its tip pushed to origin. Returns { path, head }.
function addWorktree(fx, name, branch) {
  const wt = path.join(fx.base, `wt-${name}`);
  git(fx.repo, ['worktree', 'add', '-q', '-b', branch, wt, 'develop']);
  fs.writeFileSync(path.join(wt, 'tree.txt'), `${name}\n`);
  git(wt, ['add', 'tree.txt']);
  git(wt, ['commit', '-qm', `commit ${name}`]);
  git(fx.repo, ['push', '-q', 'origin', branch]);
  return { path: wt, head: git(wt, ['rev-parse', 'HEAD']) };
}

const SELF_MOUNTINFO = '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n';

// A benign fake /proc: one unrelated pid plus self, so nothing is "in use".
function emptyProc(base) {
  const dir = fs.mkdtempSync(path.join(base, 'proc-benign-'));
  fs.mkdirSync(path.join(dir, 'self'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'self', 'mountinfo'), SELF_MOUNTINFO);
  fs.mkdirSync(path.join(dir, '1'), { recursive: true });
  fs.writeFileSync(path.join(dir, '1', 'cmdline'), 'node\0benign\0');
  fs.symlinkSync('/', path.join(dir, '1', 'cwd'));
  return dir;
}

// A fake /proc whose pid 88 has its cwd inside wt: the in_use case.
function busyProc(base, wt) {
  const dir = emptyProc(base);
  fs.mkdirSync(path.join(dir, '88'), { recursive: true });
  fs.writeFileSync(path.join(dir, '88', 'cmdline'), 'node\0busy\0');
  fs.symlinkSync(wt, path.join(dir, '88', 'cwd'));
  return dir;
}

// ── fake fleet ──────────────────────────────────────────────────────────────

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

function taipeiStamp(ms) {
  const d = new Date(ms + TAIPEI_OFFSET_MS);
  const p = (v) => String(v).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// approvalRow builds ONE `fleet task approvals --json` entry — the REAL shape
// fleet ships: at_ms a string epoch-ms, executors an ARRAY of addresses,
// constraints a string (empty when unconditional). Overrides patch the
// default (valid) fields; atMs/deadlineMs anchor the year derivation.
function approvalRow({ msgId = 'REG1', executors = ['ns/build/seat-a', 'ns/build/seat-b'], sha16, deadlineMs, atMs, source = 'approve', constraints = '', scope } = {}) {
  const s = scope === undefined ? `registered-list sha256=${sha16} 到 ${taipeiStamp(deadlineMs)}` : scope;
  return {
    by: 'ns/courier/pm--claude',
    scope: s,
    at_ms: String(atMs),
    msg_id: msgId,
    executors,
    source,
    constraints,
  };
}

// A fleet binary whose approvals answer is the real JSON for the first
// `validCalls` asks and EXPIRED after that (the mid-batch case); with
// validCalls unset every ask is valid. `raw` replaces the whole stdout (the
// broken-JSON shape cases). `whoami --session <id>` prints the bare seat
// address on the first stdout line, like the real fleet.
function installFleet(dir, { rows, expiredRows, raw, validCalls, seat = 'ns/build/seat-a' } = {}) {
  const counter = path.join(dir, 'approvals-calls.txt');
  const bin = path.join(dir, 'fleet');
  const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const cfg = ${JSON.stringify({ rows: rows || null, expiredRows: expiredRows || null, raw: raw === undefined ? null : raw, validCalls: validCalls === undefined ? null : validCalls, counter })};
if (args[0] === 'whoami') {
  fs.writeSync(1, ${JSON.stringify(seat)} + '\\n');
  process.exit(0);
}
if (args[0] === 'task' && args[1] === 'approvals') {
  let n = 0;
  try { n = Number(fs.readFileSync(cfg.counter, 'utf8')) || 0; } catch {}
  n += 1;
  try { fs.writeFileSync(cfg.counter, String(n)); } catch {}
  const ok = cfg.validCalls === null || n <= cfg.validCalls;
  const out = cfg.raw !== null ? cfg.raw
    : JSON.stringify({ matched: true, approvals: (ok ? cfg.rows : cfg.expiredRows) || [] });
  fs.writeSync(1, out + '\\n');
  process.exit(0);
}
process.exit(3);
`;
  fs.writeFileSync(bin, script);
  fs.chmodSync(bin, 0o755);
  FLEET_BIN = bin;
  return bin;
}

// ── fake git: the remote get-url answer ─────────────────────────────────────
// The registered remote leg refuses a remote whose URL resolves to a path on
// THIS machine. Every fixture remote is a local path, so the CLI harness runs
// safe-delete with a shim `git` at the front of PATH that answers
// `remote get-url` with a non-local URL from a side file and passes every
// other invocation to the real git. The shim is a test affordance only —
// safe-delete itself gets no env-var backdoor.
const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
const FAKE_GIT_BIN = path.join(SANDBOX, 'fake-git-bin');
fs.mkdirSync(FAKE_GIT_BIN, { recursive: true });
fs.writeFileSync(path.join(FAKE_GIT_BIN, 'remote-url.txt'), 'ssh://private.example/hub.git\n');
fs.writeFileSync(path.join(FAKE_GIT_BIN, 'git'), `#!/usr/bin/env node
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const i = args.indexOf('remote');
if (i !== -1 && args[i + 1] === 'get-url') {
  process.stdout.write(fs.readFileSync(path.join(__dirname, 'remote-url.txt'), 'utf8'));
  process.exit(0);
}
process.exit(spawnSync(${JSON.stringify(REAL_GIT)}, args, { stdio: 'inherit' }).status || 0);
`);
fs.chmodSync(path.join(FAKE_GIT_BIN, 'git'), 0o755);

// ── list + CLI ───────────────────────────────────────────────────────────────

function writeList(dir, entries, { mutate } = {}) {
  const file = path.join(dir, 'registered-list.json');
  fs.writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (mutate) {
    // One byte different AFTER the registration recorded the old sha16.
    fs.writeFileSync(file, `${JSON.stringify(entries, null, 2)} \n`);
  }
  return { file, sha16: sha.slice(0, 16) };
}

// The newest installed fake fleet: every CLI run points AUTOPILOT_FLEET_BIN
// at it so the tool never answers from a real hub.
let FLEET_BIN = null;

function runCli(args, extraEnv = {}) {
  return spawnSync(process.execPath, [SAFE_DELETE, ...args], {
    encoding: 'utf8',
    // AUTOPILOT_FLEET_BIN for safe-delete's own ask, FLEET_BIN for the
    // fleet-task ownerAddress() helper.
    env: {
      ...ENV,
      PATH: `${FAKE_GIT_BIN}:${ENV.PATH}`,
      ...(FLEET_BIN ? { AUTOPILOT_FLEET_BIN: FLEET_BIN, FLEET_BIN } : {}),
      ...extraEnv,
    },
    timeout: 120000,
    maxBuffer: 8 << 20,
  });
}

function registeredArgs({ list, repo, registration = 'REG1', task = 'TASK1', command = 'delete', procRoot, yes = true }) {
  const args = [command, '--repo', repo, '--registered-list', list,
    '--registration', registration, '--task', task, '--test-proc-root', procRoot];
  if (yes) args.push('--yes');
  return args;
}

function parseRows(r) {
  const lines = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { rows: lines.slice(0, -1), summary: lines[lines.length - 1] };
}

// The one green shape every red case below is measured against: a clean,
// unused worktree whose tip is pushed, registered on the remote branch.
function greenFixture(label, rowOpts = {}, seatOpts = {}) {
  const fx = fixture(label);
  const wt = addWorktree(fx, label, `feat/${label}`);
  const { file, sha16 } = writeList(fx.base, [{
    repo: fx.repo, path: wt.path, head: wt.head, remote: 'origin', remote_branch: `feat/${label}`,
  }]);
  const fleetBin = installFleet(fx.base, {
    rows: [approvalRow({
      sha16,
      atMs: Date.now() - 60_000,
      deadlineMs: Date.now() + 24 * 3600 * 1000,
      ...rowOpts,
    })],
    ...seatOpts,
  });
  return { fx, wt, list: file, fleetBin };
}

// ── tests ───────────────────────────────────────────────────────────────────

test('registered list judge: every leg holds → deletable, judged only, nothing removed', (t) => {
  const g = greenFixture('judge', { });
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  const r = runCli(registeredArgs({
    list: g.list, repo: g.fx.repo, command: 'judge', procRoot: emptyProc(g.fx.base), yes: false,
  }));
  assert.equal(r.status, 0, r.stderr);
  const { rows, summary } = parseRows(r);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].deletable, true, JSON.stringify(rows[0]));
  assert.equal(rows[0].removed, false);
  assert.equal(rows[0].head, g.wt.head);
  assert.deepEqual(rows[0].reasons, []);
  assert.equal(rows[0].judged_only, true);
  assert.equal(rows[0].registration.valid, true);
  assert.equal(rows[0].registration.msg_id, 'REG1');
  assert.equal(summary.deleted, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(fs.existsSync(g.wt.path), true);
});

test('registered list delete: removed, the branch itself stays, removal log carries the registration', (t) => {
  const g = greenFixture('delete');
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  const r = runCli(registeredArgs({ list: g.list, repo: g.fx.repo, procRoot: emptyProc(g.fx.base) }));
  assert.equal(r.status, 0, r.stderr);
  const { rows, summary } = parseRows(r);
  assert.equal(rows[0].removed, true, JSON.stringify(rows[0]));
  assert.equal(rows[0].deletable, true);
  assert.equal(summary.deleted, 1);
  assert.equal(summary.skipped, 0);
  assert.equal(fs.existsSync(g.wt.path), false);
  // 分支本身不刪，只移除工作樹。
  assert.equal(git(g.fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/delete']), g.wt.head);
  // The shared worktree-removals.jsonl row carries the registration id.
  const logFile = path.join(HOME, '.autopilot', 'autopilot', 'worktree-removals.jsonl');
  const last = fs.readFileSync(logFile, 'utf8').trim().split('\n').pop();
  const entry = JSON.parse(last);
  assert.equal(entry.path, g.wt.path);
  assert.equal(entry.outcome, 'removed');
  assert.equal(entry.registration, 'REG1');
});

test('registered list delete: intent row precedes removed and both carry the pre-delete head', (t) => {
  const g = greenFixture('intentorder');
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  const r = runCli(registeredArgs({ list: g.list, repo: g.fx.repo, procRoot: emptyProc(g.fx.base) }));
  assert.equal(r.status, 0, r.stderr);
  const logFile = path.join(HOME, '.autopilot', 'autopilot', 'worktree-removals.jsonl');
  const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .filter((e) => e.path === g.wt.path);
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assert.equal(rows[0].outcome, 'intent');
  assert.equal(rows[1].outcome, 'removed');
  assert.equal(rows[0].head, g.wt.head);
  assert.equal(rows[1].head, g.wt.head);
});

test('registered list delete: unwritable removal record keeps the tree with removal_record_failed', (t) => {
  const g = greenFixture('intentblocked');
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  const autoDir = path.join(HOME, '.autopilot', 'autopilot');
  const backup = `${autoDir}.bak`;
  const hadDir = fs.existsSync(autoDir);
  if (hadDir) fs.renameSync(autoDir, backup);
  fs.mkdirSync(path.dirname(autoDir), { recursive: true });
  fs.writeFileSync(autoDir, 'blocker\n');
  let r;
  try {
    r = runCli(registeredArgs({ list: g.list, repo: g.fx.repo, procRoot: emptyProc(g.fx.base) }));
  } finally {
    fs.rmSync(autoDir, { force: true });
    if (hadDir) fs.renameSync(backup, autoDir);
  }
  assert.equal(r.status, 0, r.stderr);
  const { rows } = parseRows(r);
  assert.equal(rows[0].removed, false, JSON.stringify(rows[0]));
  assert.ok(rows[0].reasons.includes('removal_record_failed'), JSON.stringify(rows[0]));
  assert.equal(fs.existsSync(g.wt.path), true);
});

test('registered list delete: removal record written half then ENOSPC keeps the tree with removal_record_failed', (t) => {
  const g = greenFixture('intent-halfwrite');
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  // Preload for the CLI child only: the FIRST write to the removal log lands
  // half a line, the next write throws ENOSPC. appendWhole must truncate the
  // half line back, logWorktreeRemoval must return false, and the registered
  // delete must keep the tree (no intent row, no delete).
  const preload = path.join(g.fx.base, 'half-write-preload.js');
  fs.writeFileSync(preload, `'use strict';
const fs = require('fs');
const origOpen = fs.openSync;
const origWrite = fs.writeSync;
const logFds = new Set();
let stage = 0;
fs.openSync = function (p, ...rest) {
  const fd = origOpen.apply(this, [p, ...rest]);
  if (String(p).endsWith('worktree-removals.jsonl')) logFds.add(fd);
  return fd;
};
fs.writeSync = function (fd, buf, offset, length) {
  if (!logFds.has(fd) || stage >= 2) return origWrite.apply(this, arguments);
  if (stage === 0) { stage = 1; return origWrite.call(this, fd, buf, offset, Math.floor(length / 2)); }
  stage = 2;
  const err = new Error('ENOSPC: no space left on device');
  err.code = 'ENOSPC';
  throw err;
};
`);
  const logFile = path.join(HOME, '.autopilot', 'autopilot', 'worktree-removals.jsonl');
  const before = fs.existsSync(logFile) ? fs.readFileSync(logFile) : null;
  const r = runCli(registeredArgs({ list: g.list, repo: g.fx.repo, procRoot: emptyProc(g.fx.base) }),
    { NODE_OPTIONS: `--require ${preload}` });
  assert.equal(r.status, 0, r.stderr);
  const { rows } = parseRows(r);
  assert.equal(rows[0].removed, false, JSON.stringify(rows[0]));
  assert.ok(rows[0].reasons.includes('removal_record_failed'), JSON.stringify(rows[0]));
  assert.equal(fs.existsSync(g.wt.path), true);
  if (before === null) assert.equal(fs.existsSync(logFile), false, 'no half line left behind');
  else assert.deepEqual(fs.readFileSync(logFile), before, 'log truncated back byte-identically');
});

test('registered list delete without --yes only judges', (t) => {
  const g = greenFixture('judgeonly', { });
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  const r = runCli(registeredArgs({ list: g.list, repo: g.fx.repo, command: 'delete', procRoot: emptyProc(g.fx.base), yes: false }));
  assert.equal(r.status, 0, r.stderr);
  const { rows } = parseRows(r);
  assert.equal(rows[0].deletable, true);
  assert.equal(rows[0].removed, false);
  assert.equal(rows[0].judged_only, true);
  assert.equal(fs.existsSync(g.wt.path), true);
});

test('usage: the three arguments are inseparable and never mix with --list/--worktree/--branch', (t) => {
  const g = greenFixture('usage', { });
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  const base = ['judge', '--repo', g.fx.repo, '--test-proc-root', emptyProc(g.fx.base)];
  // each one alone → 2
  for (const args of [
    [...base, '--registered-list', g.list],
    [...base, '--registration', 'REG1'],
    [...base, '--task', 'TASK1'],
  ]) {
    assert.equal(runCli(args).status, 2, args.join(' '));
  }
  // pairs → 2
  for (const args of [
    [...base, '--registered-list', g.list, '--registration', 'REG1'],
    [...base, '--registered-list', g.list, '--task', 'TASK1'],
    [...base, '--registration', 'REG1', '--task', 'TASK1'],
  ]) {
    assert.equal(runCli(args).status, 2, args.join(' '));
  }
  // mixed with the plain modes → 2
  for (const extra of [
    ['--list', g.list],
    ['--worktree', g.wt.path],
    ['--branch', 'feat/delete'],
  ]) {
    assert.equal(runCli([...base, '--registered-list', g.list, '--registration', 'REG1', '--task', 'TASK1', ...extra]).status, 2);
  }
});

test('negative control: one malformed row rejects the whole list, nothing judged', (t) => {
  const fx = fixture('malformed');
  t.after(() => { fs.rmSync(fx.base, { recursive: true, force: true }); });
  const a = addWorktree(fx, 'm-a', 'feat/m-a');
  const b = addWorktree(fx, 'm-b', 'feat/m-b');
  const list = path.join(fx.base, 'list.json');
  // The second row's head is not 40 hex: the WHOLE list is refused.
  fs.writeFileSync(list, `${JSON.stringify([
    { repo: fx.repo, path: a.path, head: a.head, remote: 'origin', remote_branch: 'feat/m-a' },
    { repo: fx.repo, path: b.path, head: 'zz', remote: 'origin', remote_branch: 'feat/m-b' },
  ])}\n`);
  const r = runCli(['judge', '--repo', fx.repo, '--registered-list', list,
    '--registration', 'REG1', '--task', 'TASK1']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--registered-list rejected/);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(a.path), true);
  assert.equal(fs.existsSync(b.path), true);
});

// Each red case differs from the green shape in exactly ONE leg.
const mismatches = [
  { name: 'registration expired', expectWhy: 'registration_expired' },
  { name: 'source is pm_ruling, not approve', source: 'pm_ruling', expectWhy: 'approval_not_found' },
  { name: 'executor is another seat', executors: ['ns/build/other-seat'], expectWhy: 'executor_not_seat' },
  { name: 'list changed by one byte after registration', mutateList: true, expectWhy: 'scope_sha_missing' },
  { name: 'constraints carry extra conditions', constraints: '先跑完整備份再刪', expectWhy: 'constraints_present' },
  { name: 'two approval rows share the msg_id', duplicate: true, expectWhy: 'approval_ambiguous' },
  { name: 'approvals answer is broken JSON', fleetRaw: 'approvals: mostly fine', expectWhy: 'approvals_parse_failed' },
  { name: 'approvals is not an array', fleetRaw: JSON.stringify({ matched: true, approvals: { nope: true } }), expectWhy: 'approvals_not_array' },
  { name: 'at_ms is not the string epoch', rowsFn: (sha16, now) => [{ ...approvalRow({ sha16, atMs: now - 60_000 }), at_ms: 1798191550830 }], expectWhy: 'approval_bad_row' },
  { name: 'scope without the list sha', rowsFn: (sha16, now) => [{ ...approvalRow({ sha16, atMs: now - 60_000 }), scope: `registered-list 到 ${taipeiStamp(now + 24 * 3600 * 1000)}` }], expectWhy: 'scope_sha_missing' },
  { name: 'scope without a deadline', rowsFn: (sha16, now) => [{ ...approvalRow({ sha16, atMs: now - 60_000 }), scope: `registered-list sha256=${sha16}` }], expectWhy: 'scope_deadline_missing' },
  { name: 'worktree HEAD moved', headMoved: true, expectReason: 'head_changed' },
  { name: 'remote branch lacks the commit', unpushed: true, expectReason: 'not_on_registered_branch' },
  { name: 'remote unreachable', remote: 'dead-remote', expectReason: 'not_on_registered_branch' },
  { name: 'remote name not in git remote', remoteMissing: true, expectReason: 'not_on_registered_branch' },
  { name: 'uncommitted file', dirty: true, expectReason: 'dirty' },
  { name: 'ignored non-build file', ignored: true, expectReason: 'dirty_ignored' },
  { name: 'a process is using the tree', busy: true, expectReason: 'in_use' },
];

for (const mm of mismatches) {
  test(`must-keep: ${mm.name} keeps the tree`, (t) => {
    const fx = fixture(`keep-${mm.expectReason}`);
    t.after(() => { fs.rmSync(fx.base, { recursive: true, force: true }); });
    const wt = addWorktree(fx, 'kept', 'feat/kept');
    let head = wt.head;
    if (mm.headMoved || mm.unpushed) {
      fs.writeFileSync(path.join(wt.path, 'moved.txt'), 'moved\n');
      git(wt.path, ['add', 'moved.txt']);
      git(wt.path, ['commit', '-qm', 'move head']);
      head = git(wt.path, ['rev-parse', 'HEAD']);
      if (mm.headMoved) git(fx.repo, ['push', '-q', 'origin', 'feat/kept']);
    }
    if (mm.dirty) fs.writeFileSync(path.join(wt.path, 'stray.txt'), 'stray\n');
    if (mm.ignored) fs.writeFileSync(path.join(wt.path, 'note.log'), 'ignored content\n');
    if (mm.remote) git(fx.repo, ['remote', 'add', mm.remote, path.join(fx.base, 'no-such.git')]);

    const listHead = mm.headMoved ? wt.head : head; // headMoved: list says the OLD head
    const remoteName = mm.remoteMissing ? 'ghost-remote' : (mm.remote || 'origin');
    const { file, sha16 } = writeList(fx.base, [{
      repo: fx.repo, path: wt.path, head: listHead, remote: remoteName, remote_branch: 'feat/kept',
    }]);
    if (mm.mutateList) writeList(fx.base, [{
      repo: fx.repo, path: wt.path, head: listHead, remote: remoteName, remote_branch: 'feat/kept',
    }], { mutate: true });
    const now = Date.now();
    // at_ms anchored 2 days back so the year derivation for a PAST deadline
    // (the expired case) still lands on this year.
    const anchor = { sha16, atMs: now - 2 * 24 * 3600 * 1000, deadlineMs: now + 24 * 3600 * 1000 };
    installFleet(fx.base, {
      rows: mm.rowsFn
        ? mm.rowsFn(sha16, now)
        : mm.duplicate
          ? [approvalRow(anchor), approvalRow(anchor)]
          : [approvalRow({
            ...anchor,
            ...(mm.expectWhy === 'registration_expired' ? { deadlineMs: now - 3600 * 1000 } : {}),
            ...(mm.source ? { source: mm.source } : {}),
            ...(mm.executors ? { executors: mm.executors } : {}),
            ...(mm.constraints ? { constraints: mm.constraints } : {}),
          })],
      ...(mm.fleetRaw !== undefined ? { raw: mm.fleetRaw } : {}),
    });

    const procRoot = mm.busy ? busyProc(fx.base, wt.path) : emptyProc(fx.base);
    const r = runCli(registeredArgs({ list: file, repo: fx.repo, command: 'delete', procRoot }));
    assert.equal(r.status, 0, r.stderr);
    const { rows, summary } = parseRows(r);
    assert.equal(rows.length, 1);
    if (mm.expectWhy) {
      assert.equal(rows[0].deletable, false, JSON.stringify(rows[0]));
      assert.equal(rows[0].registration.valid, false);
      assert.equal(rows[0].registration.why, mm.expectWhy);
      assert.deepEqual(rows[0].reasons, ['registration_invalid']);
    } else {
      assert.equal(rows[0].deletable, false, JSON.stringify(rows[0]));
      assert.ok(rows[0].reasons.includes(mm.expectReason), JSON.stringify(rows[0]));
      assert.equal(rows[0].registration.valid, true);
    }
    assert.equal(rows[0].removed, false);
    assert.equal(summary.deleted, 0);
    assert.equal(fs.existsSync(wt.path), true, 'the tree stays');
  });
}

test('24:00 counts as next-day midnight', (t) => {
  const fx = fixture('midnight');
  t.after(() => { fs.rmSync(fx.base, { recursive: true, force: true }); });
  const wt = addWorktree(fx, 'midnight', 'feat/midnight');
  const { file, sha16 } = writeList(fx.base, [{
    repo: fx.repo, path: wt.path, head: wt.head, remote: 'origin', remote_branch: 'feat/midnight',
  }]);
  // 到 <today> 24:00 — next-day 00:00 Taipei, still in the future.
  installFleet(fx.base, {
    rows: [approvalRow({
      sha16,
      atMs: Date.now() - 60_000,
      scope: `registered-list sha256=${sha16} 到 ${taipeiStamp(Date.now() - 60_000).slice(0, 5)} 24:00`,
    })],
  });
  const r = runCli(registeredArgs({ list: file, repo: fx.repo, command: 'judge', procRoot: emptyProc(fx.base), yes: false }));
  assert.equal(r.status, 0, r.stderr);
  const { rows } = parseRows(r);
  assert.equal(rows[0].deletable, true, JSON.stringify(rows[0]));
});

test('three trees, one mismatched: the other two still go', (t) => {
  const fx = fixture('three');
  t.after(() => { fs.rmSync(fx.base, { recursive: true, force: true }); });
  const good1 = addWorktree(fx, 'g1', 'feat/g1');
  const bad = addWorktree(fx, 'bad', 'feat/bad');
  const good2 = addWorktree(fx, 'g2', 'feat/g2');
  // The middle tree keeps an unpushed commit: its head is not on the remote branch.
  fs.writeFileSync(path.join(bad.path, 'late.txt'), 'late\n');
  git(bad.path, ['add', 'late.txt']);
  git(bad.path, ['commit', '-qm', 'late']);
  bad.head = git(bad.path, ['rev-parse', 'HEAD']);
  const entries = [good1, bad, good2].map((w, i) => ({
    repo: fx.repo, path: w.path, head: w.head, remote: 'origin', remote_branch: `feat/${['g1', 'bad', 'g2'][i]}`,
  }));
  const { file, sha16 } = writeList(fx.base, entries);
  installFleet(fx.base, {
    rows: [approvalRow({ sha16, atMs: Date.now() - 60_000, deadlineMs: Date.now() + 24 * 3600 * 1000 })],
  });
  const r = runCli(registeredArgs({ list: file, repo: fx.repo, procRoot: emptyProc(fx.base) }));
  assert.equal(r.status, 0, r.stderr);
  const { rows, summary } = parseRows(r);
  assert.equal(summary.deleted, 2, JSON.stringify(summary));
  assert.equal(summary.skipped, 1);
  assert.equal(rows[1].removed, false);
  assert.ok(rows[1].reasons.includes('not_on_registered_branch'), JSON.stringify(rows[1]));
  assert.equal(rows[0].removed, true);
  assert.equal(rows[2].removed, true);
  assert.equal(fs.existsSync(good1.path), false);
  assert.equal(fs.existsSync(good2.path), false);
  assert.equal(fs.existsSync(bad.path), true);
  for (const branch of ['feat/g1', 'feat/bad', 'feat/g2']) {
    assert.equal(git(fx.repo, ['rev-parse', '--verify', `refs/heads/${branch}`]).length, 40);
  }
});

test('registration dying mid-batch: the rest of the batch is not deleted', (t) => {
  const fx = fixture('midbatch');
  t.after(() => { fs.rmSync(fx.base, { recursive: true, force: true }); });
  const a = addWorktree(fx, 'a', 'feat/m-a');
  const b = addWorktree(fx, 'b', 'feat/m-b');
  const entries = [a, b].map((w, i) => ({
    repo: fx.repo, path: w.path, head: w.head, remote: 'origin', remote_branch: `feat/m-${i === 0 ? 'a' : 'b'}`,
  }));
  const { file, sha16 } = writeList(fx.base, entries);
  const now = Date.now();
  // approvals ask #1 (batch start) and #2 (before delete 1) are valid, and
  // #3 is deleteWorktree's final revalidation right before removal; from
  // #4 on the registration reads EXPIRED.
  installFleet(fx.base, {
    validCalls: 3,
    rows: [approvalRow({ sha16, atMs: now - 60_000, deadlineMs: now + 24 * 3600 * 1000 })],
    expiredRows: [approvalRow({ sha16, atMs: now - 3 * 24 * 3600 * 1000, deadlineMs: now - 2 * 24 * 3600 * 1000 })],
  });
  const r = runCli(registeredArgs({ list: file, repo: fx.repo, procRoot: emptyProc(fx.base) }));
  assert.equal(r.status, 0, r.stderr);
  const { rows, summary } = parseRows(r);
  assert.equal(rows[0].removed, true, JSON.stringify(rows[0]));
  assert.equal(rows[1].removed, false, JSON.stringify(rows[1]));
  assert.equal(rows[1].reasons.includes('registration_invalid'), true);
  assert.equal(rows[1].registration.valid, false);
  assert.equal(rows[1].registration.why, 'registration_expired');
  assert.equal(summary.deleted, 1);
  assert.equal(fs.existsSync(a.path), false);
  assert.equal(fs.existsSync(b.path), true);
});

test('fleet approvals unreadable: the whole batch stops with registration_invalid', (t) => {
  const fx = fixture('fleetdown');
  t.after(() => { fs.rmSync(fx.base, { recursive: true, force: true }); });
  const wt = addWorktree(fx, 'down', 'feat/down');
  const { file } = writeList(fx.base, [{
    repo: fx.repo, path: wt.path, head: wt.head, remote: 'origin', remote_branch: 'feat/down',
  }]);
  const fleetBin = path.join(fx.base, 'fleet');
  fs.writeFileSync(fleetBin, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(fleetBin, 0o755);
  FLEET_BIN = fleetBin;
  const r = runCli(registeredArgs({ list: file, repo: fx.repo, command: 'judge', procRoot: emptyProc(fx.base), yes: false }));
  assert.equal(r.status, 0, r.stderr);
  const { rows, summary } = parseRows(r);
  assert.equal(rows[0].deletable, false);
  assert.equal(rows[0].registration.valid, false);
  assert.equal(rows[0].registration.why, 'approvals_unavailable');
  assert.deepEqual(rows[0].reasons, ['registration_invalid']);
  assert.equal(summary.deleted, 0);
  assert.equal(fs.existsSync(wt.path), true);
});

test('list format: a remote or branch starting with - is refused before anything runs', (t) => {
  const fx = fixture('dash');
  t.after(() => { fs.rmSync(fx.base, { recursive: true, force: true }); });
  const wt = addWorktree(fx, 'dash', 'feat/dash');
  for (const row of [
    { repo: fx.repo, path: wt.path, head: wt.head, remote: '--upload-pack=pwn', remote_branch: 'feat/dash' },
    { repo: fx.repo, path: wt.path, head: wt.head, remote: 'origin', remote_branch: '-b' },
  ]) {
    const list = path.join(fx.base, 'dash-list.json');
    fs.writeFileSync(list, `${JSON.stringify([row])}\n`);
    const r = runCli(['judge', '--repo', fx.repo, '--registered-list', list,
      '--registration', 'REG1', '--task', 'TASK1']);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--registered-list rejected/);
    assert.equal(r.stdout, '');
    assert.equal(fs.existsSync(wt.path), true);
  }
});

test('scope carrying other time text: exactly the one 到 deadline is read', (t) => {
  const fx = fixture('decoy');
  t.after(() => { fs.rmSync(fx.base, { recursive: true, force: true }); });
  const wt = addWorktree(fx, 'decoy', 'feat/decoy');
  const { file, sha16 } = writeList(fx.base, [{
    repo: fx.repo, path: wt.path, head: wt.head, remote: 'origin', remote_branch: 'feat/decoy',
  }]);
  const deadlineMs = Date.now() + 24 * 3600 * 1000;
  installFleet(fx.base, {
    rows: [approvalRow({
      sha16,
      atMs: Date.now() - 60_000,
      deadlineMs,
      scope: `registered-list sha256=${sha16}（避開 20:40–22:50。）到 ${taipeiStamp(deadlineMs)}`,
    })],
  });
  const r = runCli(registeredArgs({ list: file, repo: fx.repo, command: 'judge', procRoot: emptyProc(fx.base), yes: false }));
  assert.equal(r.status, 0, r.stderr);
  const { rows } = parseRows(r);
  assert.equal(rows[0].deletable, true, JSON.stringify(rows[0]));
  assert.equal(rows[0].registration.valid, true);
  assert.equal(fs.existsSync(wt.path), true);
});

// ── remote_repo: verify the registered remote from ANOTHER repo ────────────
// A worktree whose own repo cannot reach the private hub (local-path or
// missing origin) is still deletable when the row names a repo that can.

// fixture + a second clone of the same private hub.
function remoteRepoFixture(label) {
  const fx = fixture(label);
  const wt = addWorktree(fx, 'rr', `feat/${label}`);
  const rrepo = path.join(fx.base, 'verify-repo');
  git(fx.base, ['clone', '-q', fx.origin, rrepo]);
  return { fx, wt, rrepo };
}

function installValidFleet(fx, sha16) {
  installFleet(fx.base, {
    rows: [approvalRow({
      sha16,
      atMs: Date.now() - 60_000,
      deadlineMs: Date.now() + 24 * 3600 * 1000,
    })],
  });
}

test('remote_repo given and the commit is on its remote branch: deletable, row names the repo', (t) => {
  const g = remoteRepoFixture('rrepo-ok');
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  const withField = writeList(g.fx.base, [{
    repo: g.fx.repo, path: g.wt.path, head: g.wt.head, remote: 'origin', remote_branch: 'feat/rrepo-ok',
    remote_repo: g.rrepo,
  }]);
  installValidFleet(g.fx, withField.sha16);
  const r = runCli(registeredArgs({
    list: withField.file, repo: g.fx.repo, command: 'judge', procRoot: emptyProc(g.fx.base), yes: false,
  }));
  assert.equal(r.status, 0, r.stderr);
  const { rows } = parseRows(r);
  assert.equal(rows[0].deletable, true, JSON.stringify(rows[0]));
  assert.deepEqual(rows[0].reasons, []);
  assert.equal(rows[0].remote_repo, g.rrepo);
  // Without the field the output row stays without it.
  const noField = writeList(g.fx.base, [{
    repo: g.fx.repo, path: g.wt.path, head: g.wt.head, remote: 'origin', remote_branch: 'feat/rrepo-ok',
  }]);
  installValidFleet(g.fx, noField.sha16);
  const r2 = runCli(registeredArgs({
    list: noField.file, repo: g.fx.repo, command: 'judge', procRoot: emptyProc(g.fx.base), yes: false,
  }));
  assert.equal(r2.status, 0, r2.stderr);
  const rows2 = parseRows(r2).rows;
  assert.equal(rows2[0].deletable, true, JSON.stringify(rows2[0]));
  assert.equal('remote_repo' in rows2[0], false);
});

test('remote_repo remote lacks the commit: the tree stays', (t) => {
  const g = remoteRepoFixture('rrepo-lack');
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  // A commit pushed nowhere: neither the hub nor the verify repo has it.
  fs.writeFileSync(path.join(g.wt.path, 'late.txt'), 'late\n');
  git(g.wt.path, ['add', 'late.txt']);
  git(g.wt.path, ['commit', '-qm', 'late']);
  const head = git(g.wt.path, ['rev-parse', 'HEAD']);
  const { file, sha16 } = writeList(g.fx.base, [{
    repo: g.fx.repo, path: g.wt.path, head, remote: 'origin', remote_branch: 'feat/rrepo-lack',
    remote_repo: g.rrepo,
  }]);
  installValidFleet(g.fx, sha16);
  const r = runCli(registeredArgs({ list: file, repo: g.fx.repo, procRoot: emptyProc(g.fx.base) }));
  assert.equal(r.status, 0, r.stderr);
  const { rows, summary } = parseRows(r);
  assert.equal(rows[0].deletable, false, JSON.stringify(rows[0]));
  assert.ok(rows[0].reasons.includes('not_on_registered_branch'), JSON.stringify(rows[0]));
  assert.equal(rows[0].removed, false);
  assert.equal(summary.deleted, 0);
  assert.equal(fs.existsSync(g.wt.path), true);
});

test('remote_repo format: a relative path or a non-string rejects the whole list', (t) => {
  const g = remoteRepoFixture('rrepo-fmt');
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  for (const bad of ['relative/verify-repo', 42]) {
    const { file } = writeList(g.fx.base, [{
      repo: g.fx.repo, path: g.wt.path, head: g.wt.head, remote: 'origin', remote_branch: 'feat/rrepo-fmt',
      remote_repo: bad,
    }]);
    const r = runCli(['judge', '--repo', g.fx.repo, '--registered-list', file,
      '--registration', 'REG1', '--task', 'TASK1']);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--registered-list rejected: list_bad_remote_repo/);
    assert.equal(r.stdout, '');
    assert.equal(fs.existsSync(g.wt.path), true);
  }
});

test('remote_repo is a symlink: that tree is not on a registered branch', (t) => {
  const g = remoteRepoFixture('rrepo-link');
  t.after(() => { fs.rmSync(g.fx.base, { recursive: true, force: true }); });
  const link = path.join(g.fx.base, 'verify-link');
  fs.symlinkSync(g.rrepo, link);
  const { file, sha16 } = writeList(g.fx.base, [{
    repo: g.fx.repo, path: g.wt.path, head: g.wt.head, remote: 'origin', remote_branch: 'feat/rrepo-link',
    remote_repo: link,
  }]);
  installValidFleet(g.fx, sha16);
  const r = runCli(registeredArgs({ list: file, repo: g.fx.repo, procRoot: emptyProc(g.fx.base) }));
  assert.equal(r.status, 0, r.stderr);
  const { rows, summary } = parseRows(r);
  assert.equal(rows[0].deletable, false, JSON.stringify(rows[0]));
  assert.ok(rows[0].reasons.includes('not_on_registered_branch'), JSON.stringify(rows[0]));
  assert.equal(summary.deleted, 0);
  assert.equal(fs.existsSync(g.wt.path), true);
});

test('local-path remote URL: refused with the seam off, deletable with it on', (t) => {
  const sd = require('./safe-delete.js');
  const fx = fixture('rrepo-local');
  t.after(() => { fs.rmSync(fx.base, { recursive: true, force: true }); });
  const wt = addWorktree(fx, 'loc', 'feat/rrepo-local');
  const item = {
    repo: fx.repo, path: wt.path, head: wt.head, remote: 'origin', remote_branch: 'feat/rrepo-local',
  };
  // The fixture remote IS a local path; the CLI ctx never carries the seam.
  const off = sd.judgeRegisteredWorktree({ item, ctx: { procRoot: emptyProc(fx.base) } });
  assert.equal(off.deletable, false, JSON.stringify(off));
  assert.ok(off.reasons.includes('not_on_registered_branch'), JSON.stringify(off));
  // The ctx-only test seam: same row, same local remote, judged backed up.
  const on = sd.judgeRegisteredWorktree({ item, ctx: { procRoot: emptyProc(fx.base), allowLocalRemote: true } });
  assert.equal(on.deletable, true, JSON.stringify(on));
  assert.deepEqual(on.reasons, []);
  assert.equal(fs.existsSync(wt.path), true);
});
