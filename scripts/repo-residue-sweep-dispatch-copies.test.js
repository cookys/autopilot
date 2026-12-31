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
const safeDelete = require('./lib/safe-delete');
const script = require.resolve('./repo-residue-sweep');
const id = '01MB36S142ZEXH61RE5Q1BS99C';
const now = '2026-12-30T00:00:00Z';

function git(cwd, args, date = new Date(Date.parse(now) - 24 * 3600000).toISOString()) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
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
  const savedHome = process.env.HOME;
  const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.HOME = root;
  process.env.GIT_CONFIG_GLOBAL = path.join(root, '.gitconfig');
  t.after(() => { if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome; if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = savedGlobal; fs.rmSync(root, { recursive: true, force: true }); });
  // Scan root has the seat-tmp shape the scope rule requires.
  const scanRoot = path.join(root, 'seat-tmp', 'test-seat');
  fs.mkdirSync(scanRoot, { recursive: true });
  const dir = path.join(scanRoot, 'clone');
  const states = path.join(root, 'states.json');
  const proc = fakeProc(root);
  git(root, ['init', '--bare', '-b', 'develop', 'origin']);
  git(root, ['clone', 'origin', dir]);
  // Remote proof must see a non-local URL: point origin at the invalid https
  // URL and translate it back to the local bare repo via HOME/.gitconfig.
  fs.writeFileSync(path.join(root, '.gitconfig'), `[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = false\n[protocol "file"]\n\tallow = always\n[url "${root}/origin"]\n\tinsteadOf = https://remote.invalid/origin\n`);
  git(dir, ['remote', 'set-url', 'origin', 'https://remote.invalid/origin']);
  const file = path.join(dir, 'a');
  fs.writeFileSync(file, 'base');
  git(dir, ['add', 'a']);
  git(dir, ['commit', '-m', 'base']);
  git(dir, ['push', 'origin', 'develop']);
  // Clone's own commit: pushed to origin/feat, not merged into develop, so
  // merge-base(develop, HEAD)..HEAD is exactly this one commit.
  git(dir, ['commit', '--allow-empty', '-m', trailer ? `own work\n\nFleet-Task: ${id}` : 'own work']);
  git(dir, ['push', 'origin', 'HEAD:refs/heads/feat']);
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
  function backdate(base, hours, from = Date.parse(now)) {
    const time = new Date(from - hours * 3600000);
    for (const p of [base, path.join(base, '.git'), path.join(base, '.git', 'HEAD'), path.join(base, '.git', 'index'),
      path.join(base, '.git', 'logs', 'HEAD'), path.join(base, '.git', 'config'), path.join(base, '.git', 'FETCH_HEAD'),
      path.join(base, '.git', 'packed-refs'), path.join(base, '.git', 'refs'), path.join(base, '.git', 'objects')]) {
      try { fs.utimesSync(p, time, time); } catch { /* absent paths do not count */ }
    }
    return time;
  }
  function report(hours = 24, ...args) {
    backdate(dir, hours);
    return json('dispatch-copies', '--root', scanRoot, '--now', now, '--task-states', states, ...args);
  }
  function applyReport(hours = 25, ...args) {
    // --apply refuses --now, so ages here are relative to the real clock.
    backdate(dir, hours, Date.now());
    const r = run('dispatch-copies', '--root', scanRoot, '--task-states', states, '--apply', '--yes', '--json', ...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  function gitAt(cwd, iso, ...args) { return git(cwd, args, iso); }
  return { root, scanRoot, dir, file, states, proc, env, run, json, report, applyReport, backdate, gitAt };
}

function modules(dir) {
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg'), 'content');
}

for (const [name, reason, prepare] of [
  ['unpushed branch', ['unpushed_ref', 'unpushed_commit'], ({ dir }) => git(dir, ['commit', '--allow-empty', '-m', `local\n\nFleet-Task: ${id}`])],
  ['detached HEAD', ['unpushed_ref', 'unpushed_commit'], ({ dir }) => {
    git(dir, ['checkout', '--detach']);
    git(dir, ['commit', '--allow-empty', '-m', `detached\n\nFleet-Task: ${id}`]);
  }],
  ['modified file', 'dirty', ({ file }) => fs.appendFileSync(file, 'edit')],
  ['unignored modules', 'dirty', ({ dir }) => modules(dir)],
  ['busy cwd', 'in_use', ({ proc, dir }) => {
    const cwd = path.join(proc, '1', 'cwd');
    fs.unlinkSync(cwd);
    fs.symlinkSync(path.join(dir, '.git'), cwd);
  }],
  ['unreadable proc', 'use_unknown', ({ proc }) => fs.renameSync(proc, proc + '-gone')],
  ['recent', 'too_recent', ({ dir, gitAt }) => {
    // Fresh pushed commit one hour before --now: age must follow the commit,
    // not the top-level directory mtime (report() still backdates the dir).
    gitAt(dir, new Date(Date.parse(now) - 3600000).toISOString(), 'commit', '--allow-empty', '-m', `fresh\n\nFleet-Task: ${id}`);
    git(dir, ['push', 'origin', 'HEAD:refs/heads/feat']);
  }],
  ['missing trailer', 'task_id_unknown'],
  ['active task', 'task_open', ({ states }) => fs.writeFileSync(states, JSON.stringify({ [id]: 'running' }))],
  ['missing state', 'task_status_unknown', ({ states }) => fs.writeFileSync(states, '{}')],
  ['no mainline', 'no_remote_mainline', ({ dir }) => git(dir, ['remote', 'remove', 'origin'])],
]) {
  test(name, (t) => {
    const f = fixture(t, reason !== 'task_id_unknown');
    prepare?.(f);
    if (reason === 'no_remote_mainline') {
      // Remote removed: discovery cannot identify it as a clone, so it is
      // excluded rather than judged. With the remote back but no refs, the
      // judge itself reports no_remote_mainline.
      const excluded = f.report(25);
      assert.deepEqual(excluded.copies, []);
      assert.equal(excluded.excluded[0].reason, 'no_origin');
      git(f.dir, ['remote', 'add', 'origin', path.join(f.root, 'origin')]);
      const [row] = f.report(25).copies;
      assert.equal(row.decision, 'keep');
      assert.deepEqual(row.reasons, ['origin_local', 'no_remote_mainline']);
      return;
    }
    const expected = Array.isArray(reason) ? reason : [reason];
    const [row] = f.report(reason === 'too_recent' ? 23 : 25).copies;
    assert.equal(row.decision, ['task_id_unknown', 'task_status_unknown'].includes(reason) ? 'review' : 'keep');
    assert.deepEqual(row.reasons, expected);
    if (reason === 'needs_root_query') assert.deepEqual(row.needs_root_query, [f.dir]);
  });
}

test('dry run at threshold counts only clones and leaves index untouched', (t) => {
  const { dir, report, file } = fixture(t);
  fs.utimesSync(file, 100, 100);
  const index = path.join(dir, '.git', 'index');
  const before = fs.readFileSync(index);
  const r = report();
  assert.equal(r.schema, 'autopilot.dispatch-copies/1');
  assert.equal(r.dry_run, true);
  assert.equal(r.min_age_hours, 24);
  const bytes = r.copies[0].bytes;
  assert.ok(bytes > 0);
  assert.deepEqual(r.copies, [{ path: dir, decision: 'delete', reasons: [], task_ids: [id], bytes, age_hours: 24, last_modified: new Date(Date.parse(now) - 24 * 3600000).toISOString() }]);
  assert.deepEqual(r.counts, { copies_total: 1, copies_deletable: 1, copies_review: 0, copies_keep: 0, copies_total_bytes: bytes, copies_deletable_bytes: bytes, copies_review_bytes: 0, copies_keep_bytes: 0, copies_root_query_only: 0, copies_root_query_only_bytes: 0, copies_removed: 0, copies_removed_bytes: 0 });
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

test('one batch fleet call covers every id; empty batch is review, not keep', (t) => {
  const { root, dir, env, run } = fixture(t);
  const other = '01MB36S142ZEXH61RE5Q1BS99D';
  git(dir, ['commit', '--allow-empty', '-m', `other\n\nFleet-Task: ${other}`]);
  git(dir, ['push', 'origin', 'HEAD:refs/heads/feat']);
  env.PATH = root + path.delimiter + env.PATH;
  env.CALLS = path.join(root, 'calls');
  fs.writeFileSync(path.join(root, 'fleet'), `#!/bin/sh
echo "$*" >> "$CALLS"
if [ "$*" = "tasks --all --include-terminal --no-comments --json" ]; then
  if [ "$CODE" = "1" ]; then echo '[]'; else echo '[{"task_id":"${id}","state":"cancelled"},{"task_id":"${other}","state":"failed"}]'; fi
  exit 0
fi
exit 2
`, { mode: 0o755 });
  const human = () => run('dispatch-copies', '--copy', dir, '--min-age-hours', '0').stdout;
  env.CODE = '1';
  assert.match(human(), /^待看 /);
  assert.match(human(), /task_status_unknown\n$/);
  env.CODE = '0';
  assert.match(human(), /^可收 /);
  assert.match(human(), /空跑通過\n$/);
  const calls = fs.readFileSync(env.CALLS, 'utf8').trim().split('\n');
  assert.equal(calls.length, 4);
  assert.ok(calls.every(line => line === 'tasks --all --include-terminal --no-comments --json'));
});

test('a new unpushed ref after the first pass fails the ancestry recheck', (t) => {
  const { dir } = fixture(t);
  const row = sweep.judgeDispatchCopy(dir, {
    minAgeHours: 0, nowMs: Date.parse(now) + 48 * 3600000, inUse: () => ({ busy: false }),
    taskState() {
      git(dir, ['commit', '--allow-empty', '-m', 'arrived during check']);
      return 'done';
    },
  });
  assert.deepEqual(row.reasons, ['recheck_failed']);
});

test('side branch gaining an open Fleet-Task (pushed) before final recheck blocks delete', (t) => {
  const f = fixture(t);
  const sideId = '01MB36S142ZEXH61RE5Q1BS99G';
  git(f.dir, ['branch', 'side']);
  git(f.dir, ['push', 'origin', 'HEAD:refs/heads/side']);
  let mutated = false;
  const row = sweep.judgeDispatchCopy(f.dir, {
    minAgeHours: 0, nowMs: Date.parse(now) + 48 * 3600000, inUse: () => ({ busy: false }),
    cleanStatus: () => ({ clean: true }),
    taskState(taskId) {
      if (taskId === sideId) return 'running';
      if (!mutated) {
        mutated = true;
        git(f.dir, ['checkout', 'side']);
        git(f.dir, ['commit', '--allow-empty', '-m', `late side work\n\nFleet-Task: ${sideId}`]);
        git(f.dir, ['push', 'origin', 'HEAD:refs/heads/side']);
        git(f.dir, ['checkout', 'develop']);
      }
      return 'done';
    },
  });
  assert.equal(mutated, true);
  assert.notEqual(row.decision, 'delete');
  assert.ok(row.reasons.includes('task_open') || row.reasons.includes('recheck_failed'), JSON.stringify(row.reasons));
});

test('unreadable index keeps clone and makes worktree unverifiable', (t) => {
  const { dir, root, json, report } = fixture(t);
  const wt = path.join(root, 'linked');
  git(dir, ['worktree', 'add', '-b', 'side', wt]);
  for (const tree of [dir, wt]) {
    fs.writeFileSync(path.join(git(tree, ['rev-parse', '--absolute-git-dir']), 'index'), 'broken');
  }
  assert.deepEqual(report().copies[0].reasons, ['has_linked_worktrees', 'git_unreadable']);
  const scan = json('scan', '--repo', dir, '--integration-ref', 'HEAD');
  assert.equal(scan.worktrees.find(row => row.path === wt).class, 'unverifiable');
});

test('~/projects depth-1 main repos are never listed or judged', (t) => {
  const f = fixture(t);
  const main = path.join(f.root, 'projects', 'mainrepo');
  fs.mkdirSync(path.dirname(main), { recursive: true });
  git(f.root, ['clone', 'origin', main]);
  fs.writeFileSync(path.join(main, 'x'), 'x');
  git(main, ['add', 'x']);
  git(main, ['commit', '-m', 'main work']);
  const r = f.json('dispatch-copies', '--root', f.scanRoot, '--now', now, '--task-states', f.states);
  assert.deepEqual(r.copies.map(c => c.path), [f.dir]);
  assert.deepEqual(r.excluded, []);
  const byCopy = f.json('dispatch-copies', '--copy', main, '--now', now, '--task-states', f.states);
  assert.deepEqual(byCopy.copies, []);
  assert.deepEqual(byCopy.excluded, [{ path: main, reason: 'mainline_projects_depth1' }]);
  const byRoot = f.json('dispatch-copies', '--root', path.join(f.root, 'projects'), '--now', now, '--task-states', f.states);
  assert.deepEqual(byRoot.copies, []);
  assert.equal(byRoot.excluded[0].reason, 'mainline_projects_depth1');
});

test('task ids come only from merge-base..HEAD, not the pushed base history', (t) => {
  const f = fixture(t);
  const other = '01MB36S142ZEXH61RE5Q1BS99E';
  git(f.dir, ['commit', '--allow-empty', '-m', `later\n\nFleet-Task: ${other}`]);
  const seen = [];
  const row = sweep.judgeDispatchCopy(f.dir, { minAgeHours: 0, inUse: () => ({ busy: false }),
    cleanStatus: () => ({ clean: true }), taskState: (taskId) => { seen.push(taskId); return 'done'; } });
  // Only the two clone commits are in range; the pushed base commit's
  // history is not scanned.
  assert.deepEqual(row.task_ids, [other, id]);
  assert.deepEqual(seen, [other, id]);
  assert.deepEqual(row.reasons, ['unpushed_ref', 'unpushed_commit']);
  assert.equal(row.decision, 'keep');
});

test('hippo class: all four conditions pass but the id has no state -> review, not keep', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.states, JSON.stringify({}));
  const r = f.report(25);
  const [row] = r.copies;
  assert.equal(row.decision, 'review');
  assert.deepEqual(row.reasons, ['task_status_unknown']);
  assert.equal(r.counts.copies_review, 1);
  assert.equal(r.counts.copies_keep, 0);
  assert.equal(r.counts.copies_deletable, 0);
});

test('unrecognized clone outside seat-tmp/autopilot-sbx is excluded, not judged', (t) => {
  const f = fixture(t);
  const stray = path.join(f.root, 'stray');
  git(f.root, ['clone', 'origin', stray]);
  const r = f.json('dispatch-copies', '--copy', stray, '--now', now, '--task-states', f.states);
  assert.deepEqual(r.copies, []);
  assert.deepEqual(r.excluded, [{ path: stray, reason: 'unrecognized_clone' }]);
});

test('unpushed local branch keeps clone even when HEAD is pushed', (t) => {
  const f = fixture(t);
  git(f.dir, ['branch', 'side']);
  git(f.dir, ['checkout', 'side']);
  git(f.dir, ['commit', '--allow-empty', '-m', `side work\n\nFleet-Task: ${id}`]);
  git(f.dir, ['checkout', 'develop']);
  const [row] = f.report(25).copies;
  assert.equal(row.decision, 'keep');
  assert.deepEqual(row.reasons, ['unpushed_ref', 'unpushed_branch']);
});

test('stash not covered by origin keeps clone even when HEAD is pushed', (t) => {
  const f = fixture(t);
  fs.appendFileSync(f.file, 'stash me');
  git(f.dir, ['stash', 'push', '-m', 'wip']);
  const [row] = f.report(25).copies;
  assert.equal(row.decision, 'keep');
  assert.deepEqual(row.reasons, ['unpushed_ref', 'unpushed_stash']);
});

test('age follows newest commit, not top-level directory mtime', (t) => {
  const f = fixture(t);
  // Dir backdated 25h by report(), but a pushed commit one hour before --now
  // must make the clone too recent.
  f.gitAt(f.dir, new Date(Date.parse(now) - 3600000).toISOString(), 'commit', '--allow-empty', '-m', `fresh\n\nFleet-Task: ${id}`);
  git(f.dir, ['push', 'origin', 'HEAD:refs/heads/feat']);
  const [row] = f.report(25).copies;
  assert.equal(row.age_hours, 1);
  assert.equal(row.decision, 'keep');
  assert.deepEqual(row.reasons, ['too_recent']);
});

test('--root and --copy are scanned as a union', (t) => {
  const f = fixture(t);
  const otherRoot = path.join(f.root, 'seat-tmp', 'other-seat');
  fs.mkdirSync(otherRoot, { recursive: true });
  const other = path.join(otherRoot, 'clone2');
  git(f.root, ['clone', 'origin', other]);
  git(other, ['remote', 'set-url', 'origin', 'https://remote.invalid/origin']);
  fs.writeFileSync(path.join(other, 'b'), 'b');
  git(other, ['add', 'b']);
  git(other, ['commit', '-m', `other\n\nFleet-Task: ${id}`]);
  git(other, ['push', 'origin', 'HEAD:refs/heads/feat2']);
  const time = new Date(Date.parse(now) - 25 * 3600000);
  for (const base of [f.dir, other]) {
  for (const p of [base, path.join(base, '.git'), path.join(base, '.git', 'HEAD'), path.join(base, '.git', 'index'),
    path.join(base, '.git', 'logs', 'HEAD'), path.join(base, '.git', 'config'), path.join(base, '.git', 'FETCH_HEAD'),
    path.join(base, '.git', 'packed-refs'), path.join(base, '.git', 'refs'), path.join(base, '.git', 'objects')]) {
    try { fs.utimesSync(p, time, time); } catch { /* absent */ }
  }
  }
  const r = f.json('dispatch-copies', '--root', f.scanRoot, '--copy', other, '--now', now, '--task-states', f.states);
  assert.deepEqual(r.copies.map(c => c.path).sort(), [f.dir, other].sort());
  assert.deepEqual(r.copies.map(c => c.decision), ['delete', 'delete']);
});

test('older stash entry not integrated while tip is integrated keeps clone', (t) => {
  const f = fixture(t);
  fs.appendFileSync(f.file, 'old stash');
  git(f.dir, ['stash', 'push', '-m', 'old wip']);
  fs.appendFileSync(f.file, 'new stash');
  git(f.dir, ['stash', 'push', '-m', 'new wip']);
  // Integrate only the current tip; the earlier reflog entry stays unpushed.
  git(f.dir, ['push', 'origin', 'refs/stash:refs/heads/stash-tip']);
  const [row] = f.report(25).copies;
  assert.equal(row.decision, 'keep');
  assert.ok(row.reasons.includes('unpushed_stash'), JSON.stringify(row.reasons));
});

test('side branch with open Fleet-Task keeps clone even when HEAD task is terminal', (t) => {
  const f = fixture(t);
  const sideId = '01MB36S142ZEXH61RE5Q1BS99F';
  git(f.dir, ['branch', 'side']);
  git(f.dir, ['checkout', 'side']);
  git(f.dir, ['commit', '--allow-empty', '-m', `side work\n\nFleet-Task: ${sideId}`]);
  git(f.dir, ['push', 'origin', 'HEAD:refs/heads/side']);
  git(f.dir, ['checkout', 'develop']);
  fs.writeFileSync(f.states, JSON.stringify({ [id]: 'done', [sideId]: 'running' }));
  const [row] = f.report(25).copies;
  assert.equal(row.decision, 'keep');
  assert.ok(row.reasons.includes('task_open'), JSON.stringify(row.reasons));
  assert.ok(row.task_ids.includes(sideId));
});

test('snapshot verify rejects a stale snapshot when refs moved after capture', (t) => {
  const run = (d, a) => {
    const r = spawnSync('git', ['-C', d, '--no-replace-objects', ...a], { encoding: 'utf8' });
    return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '', status: r.status };
  };
  const f = fixture(t);
  git(f.dir, ['branch', 'side']);
  git(f.dir, ['push', 'origin', 'HEAD:refs/heads/side']);
  const stale = sweep.captureDispatchCopySnapshot(f.dir, run);
  assert.ok(stale, 'snapshot capture must succeed');
  // Side branch advances (unpushed) after the snapshot was taken.
  git(f.dir, ['checkout', 'side']);
  git(f.dir, ['commit', '--allow-empty', '-m', `late side\n\nFleet-Task: ${id}`]);
  git(f.dir, ['checkout', 'develop']);
  const current = sweep.captureDispatchCopySnapshot(f.dir, run);
  assert.ok(current);
  assert.equal(sweep.dispatchCopySnapshotRefsEqual(stale, current), false);
  const verdict = sweep.verifyDispatchCopySnapshot(f.dir, stale, run,
    { minAgeHours: 0, taskState: () => 'done', currentSnapshot: current });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.reasons.includes('recheck_failed'), JSON.stringify(verdict));
});

test('stash ref with empty reflog is not integrated', () => {
  const ok = (out) => ({ ok: true, out, err: '', status: 0 });
  const run = (dir, args) => {
    if (args[0] === 'for-each-ref' && args.includes('refs/stash')) return ok('refs/stash abcdef0123456789abcdef0123456789abcdef01\n');
    if (args[0] === 'for-each-ref') return ok('refs/remotes/origin/develop 1111111111111111111111111111111111111111\n');
    if (args[0] === 'log') return ok(''); // reflog empty, tip never verified
    if (args[0] === 'merge-base') return { ok: false, out: '', err: '', status: 1 };
    throw new Error('unexpected git call: ' + args.join(' '));
  };
  assert.equal(sweep.dispatchCopyStashIntegrated('/x', run), false);
});

test('dispatchCopyAgeMs returns unknown when a required git read fails', () => {
  const ok = (out) => ({ ok: true, out, err: '', status: 0 });
  const fail = { ok: false, out: '', err: 'boom', status: 128 };
  const runFor = (overrides) => (dir, args) => {
    if (args[0] === 'for-each-ref' && args.some((a) => a.includes('taggerdate'))) return overrides.taggers ?? ok('');
    if (args[0] === 'for-each-ref') return overrides.refs ?? ok('refs/heads/develop 1000\n');
    if (args[0] === 'log' && args.includes('-g')) return overrides.stash ?? ok('2000\n');
    if (args[0] === 'log') return overrides.head ?? ok('1500');
    return fail;
  };
  assert.equal(sweep.dispatchCopyAgeMs('/x', runFor({})), 1500 * 1000);
  assert.equal(sweep.dispatchCopyAgeMs('/x', runFor({ refs: fail })), null);
  assert.equal(sweep.dispatchCopyAgeMs('/x', runFor({ head: fail })), null);
  assert.equal(sweep.dispatchCopyAgeMs('/x', runFor({ refs: ok('refs/stash 1000\n'), stash: fail })), null);
  assert.equal(sweep.dispatchCopyAgeMs('/x', runFor({ refs: ok('refs/stash 1000\n'), stash: ok('3000\n') })), 3000 * 1000);
});

test('ref moving during final verification (after first snapshot) fails recheck', (t) => {
  const { dir } = fixture(t);
  let calls = 0;
  const row = sweep.judgeDispatchCopy(dir, {
    minAgeHours: 0, nowMs: Date.parse(now) + 48 * 3600000, inUse: () => ({ busy: false }),
    taskState() {
      // First call is the pre-recheck pass; the second call happens inside
      // verifyDispatchCopySnapshot, i.e. after the first snapshot capture.
      // A snapshot captured before verification (old behaviour) cannot see
      // this move; the post-verification capture must.
      if (++calls === 2) git(dir, ['commit', '--allow-empty', '-m', 'advanced during verification']);
      return 'done';
    },
  });
  assert.equal(calls >= 2, true);
  assert.ok(row.reasons.includes('recheck_failed'), JSON.stringify(row.reasons));
  assert.notEqual(row.decision, 'delete');
});

test('snapshot equality compares stash reflog entries even when tip is unchanged', () => {
  const base = {
    anchor: 'develop', mainlineOid: '1'.repeat(40), head: '2'.repeat(40),
    mergeBase: '0'.repeat(40), remote: [['develop', '1'.repeat(40)]],
    locals: new Map([['refs/heads/develop', { oid: '2'.repeat(40), stamp: 1000 }],
      ['refs/stash', { oid: '3'.repeat(40), stamp: 2000 }]]),
    stashTip: '3'.repeat(40),
    stashEntries: [{ oid: '3'.repeat(40), stamp: 2000 }],
    headStamp: 1000,
  };
  const grown = { ...base, locals: new Map(base.locals),
    stashEntries: [{ oid: '3'.repeat(40), stamp: 2000 }, { oid: '4'.repeat(40), stamp: 3000 }] };
  const same = { ...base, locals: new Map(base.locals),
    stashEntries: [{ oid: '3'.repeat(40), stamp: 2000 }] };
  assert.equal(sweep.dispatchCopySnapshotRefsEqual(base, same), true);
  assert.equal(sweep.dispatchCopySnapshotRefsEqual(base, grown), false);
});

function assertApplyKeeps(t, prepare, expected, trailer = true) {
  const f = fixture(t, trailer);
  prepare?.(f);
  const r = f.applyReport(25);
  assert.equal(r.dry_run, false);
  assert.equal(fs.existsSync(f.dir), true, JSON.stringify(r.copies));
  const [row] = r.copies;
  assert.notEqual(row.decision, 'delete');
  for (const want of expected) assert.ok(row.reasons.includes(want), `${want} in ${JSON.stringify(row.reasons)}`);
  assert.equal(row.removed, undefined);
  return { f, r, row };
}

test('apply keeps an unpushed commit', (t) => {
  assertApplyKeeps(t, ({ dir }) => git(dir, ['commit', '--allow-empty', '-m', `local\n\nFleet-Task: ${id}`]), ['unpushed_ref']);
});

test('apply keeps a stash-only copy', (t) => {
  assertApplyKeeps(t, ({ file }) => { fs.appendFileSync(file, 'stash me'); git(path.dirname(file), ['stash', 'push', '-m', 'wip']); }, ['unpushed_ref']);
});

test('apply keeps a local tag pointing at an unpushed commit', (t) => {
  assertApplyKeeps(t, ({ dir }) => {
    git(dir, ['commit', '--allow-empty', '-m', `tagged\n\nFleet-Task: ${id}`]);
    git(dir, ['tag', 'v-unpushed']);
    git(dir, ['reset', '--hard', 'HEAD~1']);
  }, ['unpushed_ref']);
});

test('apply keeps a copy with an uncommitted file', (t) => {
  assertApplyKeeps(t, ({ file }) => fs.appendFileSync(file, 'edit'), ['dirty']);
});

test('apply keeps a copy with a process in use', (t) => {
  assertApplyKeeps(t, ({ proc, dir }) => {
    const cwd = path.join(proc, '1', 'cwd');
    fs.unlinkSync(cwd);
    fs.symlinkSync(path.join(dir, '.git'), cwd);
  }, ['in_use']);
});

test('apply keeps a copy younger than 24 hours', (t) => {
  const f = fixture(t);
  const r = f.applyReport(23);
  assert.equal(fs.existsSync(f.dir), true);
  assert.ok(r.copies[0].reasons.includes('too_recent'), JSON.stringify(r.copies[0].reasons));
});

test('apply keeps an old commit when a .git file was touched recently', (t) => {
  const f = fixture(t);
  f.backdate(f.dir, 25, Date.now());
  const fresh = new Date(Date.now() - 3600000);
  fs.utimesSync(path.join(f.dir, '.git', 'config'), fresh, fresh);
  const r = f.run('dispatch-copies', '--root', f.scanRoot, '--task-states', f.states, '--apply', '--yes', '--json');
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(fs.existsSync(f.dir), true);
  assert.ok(parsed.copies[0].reasons.includes('too_recent'), JSON.stringify(parsed.copies[0].reasons));
});

test('apply keeps a copy whose task id is unknown', (t) => {
  assertApplyKeeps(t, null, ['task_id_unknown'], false);
});

test('apply keeps a copy whose origin is a local path', (t) => {
  assertApplyKeeps(t, ({ dir, root }) => git(dir, ['remote', 'set-url', 'origin', path.join(root, 'origin')]), ['origin_local']);
});

test('apply keeps a copy with a linked worktree', (t) => {
  assertApplyKeeps(t, ({ dir, root }) => git(dir, ['worktree', 'add', '--detach', path.join(root, 'linked')]), ['has_linked_worktrees']);
});

test('apply keeps a clone-pool slot', (t) => {
  assertApplyKeeps(t, ({ dir }) => fs.writeFileSync(path.join(dir, '.git', 'autopilot-clone-pool-ready'), ''), ['shared_pool_slot']);
});

test('apply keeps a copy whose processes are unreadable and need a root query', (t) => {
  const f = fixture(t);
  // A second fake pid whose legs are unreadable: only a root query can decide it.
  const pid2 = path.join(f.proc, '2');
  fs.mkdirSync(pid2, { recursive: true });
  fs.writeFileSync(path.join(pid2, 'stat'), '2 (fake2) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\n');
  fs.writeFileSync(path.join(pid2, 'status'), `Name:\tfake2\nState:\tS (sleeping)\nUid:\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\n`);
  const r = f.applyReport(25);
  assert.equal(fs.existsSync(f.dir), true);
  assert.ok(r.copies[0].reasons.includes('needs_root_query'), JSON.stringify(r.copies[0].reasons));
});

test('apply deletes a fully proven copy', (t) => {
  const f = fixture(t);
  const r = f.applyReport(25);
  assert.equal(fs.existsSync(f.dir), false);
  assert.equal(r.copies[0].removed, true);
  assert.deepEqual(r.copies[0].remove_reasons, []);
  assert.equal(r.counts.copies_removed, 1);
  assert.ok(r.counts.copies_removed_bytes > 0);
});

test('apply deletes a copy with only ignored top-level and deep node_modules/target', (t) => {
  const f = fixture(t);
  fs.appendFileSync(path.join(f.dir, '.git', 'info', 'exclude'), '\nnode_modules/\ntarget/\n');
  modules(f.dir);
  fs.mkdirSync(path.join(f.dir, 'sub', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(f.dir, 'sub', 'node_modules', 'pkg'), 'content');
  fs.mkdirSync(path.join(f.dir, 'sub', 'target'), { recursive: true });
  fs.writeFileSync(path.join(f.dir, 'sub', 'target', 'out'), 'content');
  const r = f.applyReport(25);
  assert.equal(fs.existsSync(f.dir), false, JSON.stringify(r.copies));
  assert.equal(r.copies[0].removed, true);
});

test('without --apply a deletable copy stays on disk', (t) => {
  const f = fixture(t);
  const r = f.report(25);
  assert.equal(r.copies[0].decision, 'delete');
  assert.equal(fs.existsSync(f.dir), true);
});

test('removeDispatchClone keeps the directory when the second recheck vetoes', (t) => {
  const f = fixture(t);
  const saved = process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS;
  process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0';
  t.after(() => { if (saved === undefined) delete process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS; else process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = saved; });
  let calls = 0;
  const result = safeDelete.removeDispatchClone(f.dir, {
    ctx: safeDelete.createContext({ procRoot: f.proc }),
    recheck: () => (++calls === 1 ? [] : ['dirty']),
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, { removed: false, reasons: ['dirty'] });
  assert.equal(fs.existsSync(f.dir), true);
});

test('recent commit reachable only through a local tag makes clone too recent', (t) => {
  const f = fixture(t);
  git(f.dir, ['checkout', '--detach']);
  f.gitAt(f.dir, new Date(Date.parse(now) - 3600000).toISOString(), 'commit', '--allow-empty', '-m', `fresh\n\nFleet-Task: ${id}`);
  git(f.dir, ['push', 'origin', 'HEAD:refs/heads/feat']);
  git(f.dir, ['tag', 'recent-tag']);
  git(f.dir, ['checkout', 'develop']);
  const [row] = f.report(25).copies;
  assert.equal(row.age_hours, 1);
  assert.ok(row.reasons.includes('too_recent'), JSON.stringify(row.reasons));
});

function assertApplyRefused(t, args) {
  const f = fixture(t);
  f.backdate(f.dir, 1, Date.now());
  const r = f.run('dispatch-copies', '--root', f.scanRoot, '--task-states', f.states, '--apply', '--yes', '--json', ...args);
  assert.equal(fs.existsSync(f.dir), true, r.stdout);
  assert.equal(r.status, 2, r.stderr);
}

test('apply refuses --min-age-hours below 24', (t) => {
  assertApplyRefused(t, ['--min-age-hours', '0']);
});

test('apply refuses an explicit --now', (t) => {
  assertApplyRefused(t, ['--now', new Date(Date.now() + 48 * 3600000).toISOString()]);
});

test('apply keeps a copy with a lock file under .git/refs', (t) => {
  assertApplyKeeps(t, ({ dir }) => fs.writeFileSync(path.join(dir, '.git', 'refs', 'heads', 'feature.lock'), ''), ['git_locked']);
});

test('apply keeps a copy with a symlinked directory inside .git', (t) => {
  assertApplyKeeps(t, ({ dir, scanRoot }) => {
    const target = path.join(scanRoot, '..', 'linked-refs');
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(target, path.join(dir, '.git', 'refs', 'heads', 'linked'));
  }, ['git_locked']);
});

test('apply keeps a copy with a symlinked directory inside .git/objects/<2-hex>', (t) => {
  assertApplyKeeps(t, ({ dir, scanRoot }) => {
    const target = path.join(scanRoot, '..', 'linked-refs');
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(path.join(dir, '.git', 'objects', 'ab'), { recursive: true });
    fs.symlinkSync(target, path.join(dir, '.git', 'objects', 'ab', 'linked'));
  }, ['git_locked']);
});
