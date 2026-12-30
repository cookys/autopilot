'use strict';
require('./lib/test-git-env');
process.env.GIT_ALLOW_PROTOCOL = 'file';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const sweep = require('./repo-residue-sweep');
const script = require.resolve('./repo-residue-sweep');
const id = '01MB36S142ZEXH61RE5Q1BS99C';
const now = '2026-12-30T00:00:00Z';

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return (result.stdout || '').trim();
}
function copyOwnMountinfo(pidDir) {
  fs.mkdirSync(pidDir, { recursive: true });
  fs.writeFileSync(path.join(pidDir, 'mountinfo'), fs.readFileSync('/proc/self/mountinfo'));
}
function completeFakePid(pidDir) {
  const put = (name, body) => { const f = path.join(pidDir, name); if (!fs.existsSync(f)) fs.writeFileSync(f, body); };
  put('stat', '123 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\n');
  put('cmdline', 'node\0fake\0');
  put('maps', '');
  fs.mkdirSync(path.join(pidDir, 'fd'), { recursive: true });
  // Same namespace as this process: the fake proc root identifies a namespace by
  // the ns directory itself, so every fake pid's ns is the one self/ns directory.
  const selfNs = path.join(path.dirname(pidDir), 'self', 'ns');
  fs.mkdirSync(selfNs, { recursive: true });
  const pidNs = path.join(pidDir, 'ns');
  try { fs.lstatSync(pidNs); } catch { fs.symlinkSync(selfNs, pidNs); }
  const exe = path.join(pidDir, 'exe');
  try { fs.lstatSync(exe); } catch { fs.symlinkSync('/bin/true', exe); }
}
function fakeProc(dir) {
  const proc = path.join(dir, 'proc');
  const pid = path.join(proc, '1');
  fs.mkdirSync(pid, { recursive: true });
  copyOwnMountinfo(path.join(proc, 'self'));
  copyOwnMountinfo(pid);
  completeFakePid(pid);
  const uid = process.getuid();
  fs.writeFileSync(path.join(pid, 'status'), `Name:\tfake\nState:\tS (sleeping)\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  try { fs.unlinkSync(path.join(pid, 'cwd')); } catch { /* absent */ }
  fs.symlinkSync('/', path.join(pid, 'cwd'));
  return proc;
}

function fixture(t, trailer = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-copies-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'clone');
  const states = path.join(root, 'states.json');
  const proc = fakeProc(root);
  git(root, ['init', '--bare', '-b', 'develop', 'origin']);
  git(root, ['clone', 'origin', dir]);
  const file = path.join(dir, 'a');
  fs.writeFileSync(file, 'base');
  git(dir, ['add', 'a']);
  git(dir, ['commit', '-m', trailer ? `base\n\nFleet-Task: ${id}` : 'base']);
  git(dir, ['push', 'origin', 'develop']);
  fs.writeFileSync(states, JSON.stringify({ [id]: 'done' }));
  const env = { ...process.env, HOME: root, AUTOPILOT_RESIDUE_PROC_ROOT: proc };
  function run(...args) {
    return spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
  }
  function json(...args) {
    const r = run(...args, '--json');
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  function report(hours = 24, ...args) {
    const time = new Date(Date.parse(now) - hours * 3600000);
    fs.utimesSync(dir, time, time);
    return json('dispatch-copies', '--root', root, '--now', now, '--task-states', states, ...args);
  }
  return { root, dir, file, states, proc, env, run, json, report };
}

function modules(dir) {
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg'), 'content');
}

for (const [name, reason, prepare] of [
  ['unpushed branch', 'unpushed_commit', ({ dir }) => git(dir, ['commit', '--allow-empty', '-m', 'local'])],
  ['stash alone', 'unpushed_commit', ({ dir, file }) => {
    fs.appendFileSync(file, 'edit');
    git(dir, ['stash']);
  }],
  ['detached HEAD', 'unpushed_commit', ({ dir }) => {
    git(dir, ['checkout', '--detach']);
    git(dir, ['commit', '--allow-empty', '-m', 'detached']);
  }],
  ['modified file', 'dirty', ({ file }) => fs.appendFileSync(file, 'edit')],
  ['unignored modules', 'dirty', ({ dir }) => modules(dir)],
  ['busy cwd', 'in_use', ({ proc, dir }) => {
    const cwd = path.join(proc, '1', 'cwd');
    fs.unlinkSync(cwd);
    fs.symlinkSync(path.join(dir, '.git'), cwd);
  }],
  ['unreadable proc', 'needs_root_query', ({ proc }) => fs.renameSync(proc, proc + '-gone')],
  ['recent', 'too_recent'],
  ['missing trailer', 'task_id_unknown'],
  ['active task', 'task_open', ({ states }) => fs.writeFileSync(states, JSON.stringify({ [id]: 'running' }))],
  ['missing state', 'task_status_unknown', ({ states }) => fs.writeFileSync(states, '{}')],
  ['no mainline', 'no_remote_mainline', ({ dir }) => git(dir, ['remote', 'remove', 'origin'])],
]) {
  test(name, (t) => {
    const f = fixture(t, reason !== 'task_id_unknown');
    prepare?.(f);
    const [row] = f.report(reason === 'too_recent' ? 23 : 25).copies;
    assert.equal(row.decision, 'keep');
    assert.deepEqual(row.reasons, [reason]);
    if (reason === 'needs_root_query') assert.deepEqual(row.needs_root_query, [f.dir]);
  });
}

test('dry run at threshold skips worktrees, counts only clones and leaves index untouched', (t) => {
  const { root, dir, report, file } = fixture(t);
  git(dir, ['worktree', 'add', '--detach', path.join(root, 'linked')]);
  fs.utimesSync(file, 100, 100);
  const index = path.join(dir, '.git', 'index');
  const before = fs.readFileSync(index);
  const r = report();
  assert.equal(r.schema, 'autopilot.dispatch-copies/1');
  assert.equal(r.dry_run, true);
  assert.equal(r.min_age_hours, 24);
  const bytes = r.copies[0].bytes;
  assert.ok(bytes > 0);
  assert.deepEqual(r.copies, [{ path: dir, decision: 'delete', reasons: [], task_ids: [id], bytes, age_hours: 24 }]);
  assert.deepEqual(r.counts, { copies_total: 1, copies_deletable: 1, copies_total_bytes: bytes, copies_deletable_bytes: bytes });
  assert.deepEqual(fs.readFileSync(index), before);
});

test('ignored modules are exempt in both modes, other ignored files still count', (t) => {
  const { root, dir, report, json } = fixture(t);
  fs.appendFileSync(path.join(dir, '.git/info/exclude'), '\nnode_modules/\nprivate.txt\n');
  modules(dir);
  assert.equal(report(1, '--min-age-hours', '1', '--copy', dir).copies[0].decision, 'delete');
  const wt = path.join(root, 'linked');
  git(dir, ['worktree', 'add', '-b', 'side', wt]);
  modules(wt);
  const scan = () => json('scan', '--repo', dir, '--integration-ref', 'HEAD').worktrees.find(w => w.path === wt);
  assert.equal(scan().class, 'clean-integrated');
  fs.writeFileSync(path.join(wt, 'private.txt'), 'keep');
  const dirty = scan();
  assert.equal(dirty.class, 'dirty');
  assert.equal(dirty.dirty_lines, 1);
});

test('second status can veto deletion', (t) => {
  const { dir } = fixture(t);
  let calls = 0;
  const row = sweep.judgeDispatchCopy(dir, { minAgeHours: 0, taskState: () => 'closed',
    inUse: () => ({ busy: false }), cleanStatus: () => ({ clean: ++calls === 1, why: 'dirty' }) });
  assert.deepEqual(row.reasons, ['recheck_failed']);
});

test('--yes rejected even in value position', (t) => {
  const { run, root } = fixture(t);
  for (const args of [[root, '--yes'], ['--yes']]) {
    const r = run('dispatch-copies', '--root', ...args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /usage:.*dispatch-copies/);
  }
});

test('fleet fallback checks every task and fails closed on a failed lookup', (t) => {
  const { root, dir, env, run } = fixture(t);
  const other = '01MB36S142ZEXH61RE5Q1BS99D';
  git(dir, ['commit', '--allow-empty', '-m', `other\n\nFleet-Task: ${other}`]);
  git(dir, ['push', 'origin', 'develop']);
  env.PATH = root + path.delimiter + env.PATH;
  fs.writeFileSync(path.join(root, 'fleet'), `#!/bin/sh
case "$*" in
  "task show ${other} --json") echo '{"state":"failed"}' ;;
  "task show ${id} --json") echo '{"state":"cancelled"}'; exit "$CODE" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  const human = () => run('dispatch-copies', '--copy', dir, '--min-age-hours', '0').stdout;
  env.CODE = '1';
  assert.equal(human(), `留 ${dir} task_status_unknown\n`);
  env.CODE = '0';
  assert.equal(human(), `刪 ${dir} 空跑通過\n`);
});

test('a new unpushed ref after the first pass fails the ancestry recheck', (t) => {
  const { dir } = fixture(t);
  const row = sweep.judgeDispatchCopy(dir, {
    minAgeHours: 0, inUse: () => ({ busy: false }),
    taskState() {
      git(dir, ['commit', '--allow-empty', '-m', 'arrived during check']);
      return 'done';
    },
  });
  assert.deepEqual(row.reasons, ['recheck_failed']);
});

test('unreadable index keeps clone and makes worktree unverifiable', (t) => {
  const { dir, root, json, report } = fixture(t);
  const wt = path.join(root, 'linked');
  git(dir, ['worktree', 'add', '-b', 'side', wt]);
  for (const tree of [dir, wt]) {
    fs.writeFileSync(path.join(git(tree, ['rev-parse', '--absolute-git-dir']), 'index'), 'broken');
  }
  assert.deepEqual(report().copies[0].reasons, ['git_unreadable']);
  const scan = json('scan', '--repo', dir, '--integration-ref', 'HEAD');
  assert.equal(scan.worktrees.find(row => row.path === wt).class, 'unverifiable');
});
