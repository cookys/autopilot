'use strict';
require('./lib/test-tmp').isolateTmp('br-');

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'branch-reconcile.js');
const HOME = mkdtempSync(path.join(tmpdir(), 'br-home-'));

function git(repo, args, extraEnv) {
  const r = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: { ...envBase(), ...extraEnv },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} -> ${r.status}\n${r.stderr}`);
  }
  return r.stdout;
}

function envBase() {
  return {
    ...process.env,
    HOME,
    GIT_CONFIG_GLOBAL: path.join(HOME, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Reconcile Test',
    GIT_AUTHOR_EMAIL: 'reconcile@example.com',
    GIT_COMMITTER_NAME: 'Reconcile Test',
    GIT_COMMITTER_EMAIL: 'reconcile@example.com',
  };
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: envBase() });
}

function initRepo(t) {
  const repo = mkdtempSync(path.join(tmpdir(), 'br-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-b', 'develop']);
  git(repo, ['config', 'user.name', 'Reconcile Test']);
  git(repo, ['config', 'user.email', 'reconcile@example.com']);
  writeFileSync(path.join(repo, 'keep.txt'), 'base\n');
  git(repo, ['add', 'keep.txt']);
  git(repo, ['commit', '-m', 'base']);
  return repo;
}

function commitFile(repo, rel, body, message, trailers) {
  writeFileSync(path.join(repo, rel), body);
  git(repo, ['add', rel]);
  const args = ['commit', '-m', message];
  if (trailers) args.push('-m', trailers);
  git(repo, args);
}

function parseTsv(stdout) {
  const lines = stdout.trimEnd().split('\n');
  const summary = lines[lines.length - 1];
  const body = lines.slice(0, -1);
  const header = body[0].split('\t');
  const rows = body.slice(1).filter(Boolean).map(line => {
    const cells = line.split('\t');
    const row = {};
    header.forEach((h, i) => { row[h] = cells[i] ?? ''; });
    return row;
  });
  return { header, rows, summary };
}

test('ancestor merge is merged=ancestor with empty suggest', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-anc']);
  commitFile(repo, 'keep.txt', 'from-feature\n', 'feature change');
  git(repo, ['checkout', 'develop']);
  git(repo, ['merge', '--no-ff', 'feat-anc', '-m', 'merge feat']);
  const r = run(['--repo', repo, '--base', 'develop']);
  assert.equal(r.status, 0, r.stderr);
  const { rows, summary } = parseTsv(r.stdout);
  const row = rows.find(x => x.ref === 'feat-anc');
  assert.ok(row, r.stdout);
  assert.equal(row.merged, 'ancestor');
  assert.equal(row.suggest, '');
  assert.equal(row.unique_commits, '0');
  assert.equal(row.dirty, 'n/a');
  assert.match(row.tip, /^[0-9a-f]{12}$/);
  assert.match(summary, /^total=\d+ merged=\d+ a\?=0 b\?=0 c\?=0 dirty=0$/);
});

test('cherry-pick into base is cherry-equivalent', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-cherry']);
  commitFile(repo, 'keep.txt', 'cherry-body\n', 'cherry me');
  const tip = git(repo, ['rev-parse', 'HEAD']).trim();
  git(repo, ['checkout', 'develop']);
  commitFile(repo, 'side.txt', 'diverge\n', 'diverge so cherry-pick cannot fast-forward');
  git(repo, ['cherry-pick', tip]);
  const r = run(['--repo', repo]);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.ref === 'feat-cherry');
  assert.equal(row.merged, 'cherry-equivalent');
  assert.equal(row.suggest, '');
  assert.equal(row.unique_commits, '0');
});

test('same file content via a different commit is suggest a?', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-same']);
  commitFile(repo, 'keep.txt', 'landed\n', 'branch wording');
  git(repo, ['checkout', 'develop']);
  writeFileSync(path.join(repo, 'keep.txt'), 'landed\n');
  writeFileSync(path.join(repo, 'other.txt'), 'side\n');
  git(repo, ['add', 'keep.txt', 'other.txt']);
  git(repo, ['commit', '-m', 'base lands the same keep.txt differently']);
  const r = run(['--repo', repo]);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.ref === 'feat-same');
  assert.equal(row.merged, 'no');
  assert.equal(row.suggest, 'a?');
  assert.equal(row.evidence, 'same-content');
  assert.equal(row.files, 'keep.txt');
  assert.equal(row.unique_commits, '1');
});

test('files deleted on base are suggest b?', t => {
  const repo = initRepo(t);
  writeFileSync(path.join(repo, 'gone.txt'), 'was\n');
  git(repo, ['add', 'gone.txt']);
  git(repo, ['commit', '-m', 'add gone']);
  git(repo, ['checkout', '-b', 'feat-gone']);
  commitFile(repo, 'gone.txt', 'edited-on-branch\n', 'edit gone');
  git(repo, ['checkout', 'develop']);
  git(repo, ['rm', 'gone.txt']);
  git(repo, ['commit', '-m', 'delete gone']);
  const r = run(['--repo', repo]);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.ref === 'feat-gone');
  assert.equal(row.merged, 'no');
  assert.equal(row.suggest, 'b?');
  assert.match(row.evidence, /deleted/);
});

test('unmerged branch reports unique commits, files and Fleet-Task as c?', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-open']);
  commitFile(repo, 'keep.txt', 'only-here\n', 'real delta', 'Fleet-Task: 01TASKAAA\n');
  commitFile(repo, 'extra.txt', 'second\n', 'second delta', 'Fleet-Task: 01TASKBBB\n');
  git(repo, ['checkout', 'develop']);
  const r = run(['--repo', repo]);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.ref === 'feat-open');
  assert.equal(row.merged, 'no');
  assert.equal(row.suggest, 'c?');
  assert.equal(row.unique_commits, '2');
  assert.equal(row.files, 'keep.txt;extra.txt');
  assert.equal(row.fleet_task, '01TASKAAA;01TASKBBB');
  assert.match(row.last_commit_date, /^\d{4}-\d{2}-\d{2}$/);
  const sum = parseTsv(r.stdout).summary;
  assert.match(sum, /c\?=1/);
});

test('dirty worktree writes patch and untracked list with sha16', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-dirty']);
  git(repo, ['checkout', 'develop']);
  const wt = mkdtempSync(path.join(tmpdir(), 'br-wt-'));
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  git(repo, ['worktree', 'add', wt, 'feat-dirty']);
  writeFileSync(path.join(wt, 'keep.txt'), 'dirty-edit\n');
  writeFileSync(path.join(wt, 'new-file.txt'), 'untracked\n');
  const patchDir = mkdtempSync(path.join(tmpdir(), 'br-patch-'));
  t.after(() => rmSync(patchDir, { recursive: true, force: true }));
  const r = run(['--repo', repo, '--patch-dir', patchDir]);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.ref === 'feat-dirty');
  assert.equal(row.worktree, wt);
  assert.equal(row.dirty, 'yes');
  const patchPath = path.join(patchDir, 'feat-dirty.patch');
  const untrackedPath = path.join(patchDir, 'feat-dirty.untracked.txt');
  const patch = readFileSync(patchPath);
  const untracked = readFileSync(untrackedPath, 'utf8');
  assert.match(patch.toString('utf8'), /dirty-edit/);
  assert.match(untracked, /^new-file\.txt$/m);
  const p16 = crypto.createHash('sha256').update(patch).digest('hex').slice(0, 16);
  const u16 = crypto.createHash('sha256').update(untracked).digest('hex').slice(0, 16);
  assert.ok(row.patch.includes(`${patchPath}:${p16}`), row.patch);
  assert.ok(row.patch.includes(`${untrackedPath}:${u16}`), row.patch);
  assert.match(parseTsv(r.stdout).summary, /dirty=1/);
});

test('bad args exit 2 and a missing base exits 3', t => {
  const missing = run(['--repo', path.join(tmpdir(), 'no-such-repo-br')]);
  assert.equal(missing.status, 2);
  const bad = run(['--nope']);
  assert.equal(bad.status, 2);
  const repo = initRepo(t);
  const noBase = run(['--repo', repo, '--base', 'no-such-base']);
  assert.equal(noBase.status, 3);
});

test('the script does not change refs or config', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-ro']);
  commitFile(repo, 'keep.txt', 'ro\n', 'ro');
  git(repo, ['checkout', 'develop']);
  const beforeRef = git(repo, ['for-each-ref']);
  const beforeCfg = git(repo, ['config', '--list']);
  const r = run(['--repo', repo, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.ok(Array.isArray(parsed));
  assert.equal(parsed.at(-1).total >= 1, true);
  assert.equal(git(repo, ['for-each-ref']), beforeRef);
  assert.equal(git(repo, ['config', '--list']), beforeCfg);
});

test('name prefix wip is suggest b? and --out writes the table', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'wip-scratch']);
  commitFile(repo, 'keep.txt', 'scratch\n', 'scratch');
  git(repo, ['checkout', 'develop']);
  const out = path.join(repo, 'out.tsv');
  const r = run(['--repo', repo, '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.ref === 'wip-scratch');
  assert.equal(row.suggest, 'b?');
  assert.match(row.evidence, /wip/);
  const file = readFileSync(out, 'utf8');
  assert.ok(file.startsWith('ref\t'));
  assert.equal(file.includes('total='), false);
});

test('more than 20 files truncates the list', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-many']);
  for (let i = 0; i < 22; i++) writeFileSync(path.join(repo, `f${String(i).padStart(2, '0')}.txt`), 'x\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'many']);
  git(repo, ['checkout', 'develop']);
  const r = run(['--repo', repo]);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.ref === 'feat-many');
  assert.equal(row.unique_commits, '1');
  assert.match(row.files, /…\(\+2\)$/);
  assert.equal(row.files.split(';').length, 21);
});

test('a worktree whose branch tip is missing is listed as tip-missing, not a crash', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-gone']);
  git(repo, ['checkout', 'develop']);
  const wt = mkdtempSync(path.join(tmpdir(), 'br-wt-'));
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  git(repo, ['worktree', 'add', wt, 'feat-gone']);
  git(repo, ['update-ref', '-d', 'refs/heads/feat-gone']);
  const r = run(['--repo', repo]);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.worktree === wt);
  assert.ok(row, r.stdout);
  assert.equal(row.evidence, 'tip-missing');
  assert.equal(row.suggest, 'c?');
});

test('tip-missing worktree with untracked content reports dirty=yes and saves a patch', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-tip-gone']);
  git(repo, ['checkout', 'develop']);
  const wt = mkdtempSync(path.join(tmpdir(), 'br-wt-'));
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  git(repo, ['worktree', 'add', wt, 'feat-tip-gone']);
  git(repo, ['update-ref', '-d', 'refs/heads/feat-tip-gone']);
  writeFileSync(path.join(wt, 'untracked-tip.txt'), 'salvage-me\n');
  const patchDir = mkdtempSync(path.join(tmpdir(), 'br-patch-'));
  t.after(() => rmSync(patchDir, { recursive: true, force: true }));
  const r = run(['--repo', repo, '--patch-dir', patchDir]);
  assert.equal(r.status, 0, r.stderr);
  const parsed = parseTsv(r.stdout);
  const row = parsed.rows.find(x => x.worktree === wt);
  assert.ok(row, r.stdout);
  assert.equal(row.evidence, 'tip-missing');
  assert.equal(row.dirty, 'yes');
  const patchPath = path.join(patchDir, 'feat-tip-gone.patch');
  const untrackedPath = path.join(patchDir, 'feat-tip-gone.untracked.txt');
  const patch = readFileSync(patchPath, 'utf8');
  const untracked = readFileSync(untrackedPath, 'utf8');
  assert.ok(patch.length > 0);
  assert.match(untracked, /^untracked-tip\.txt$/m);
  assert.ok(row.patch.includes(patchPath), row.patch);
  assert.match(parsed.summary, /dirty=1/);
});

test('a worktree whose directory was removed reports worktree-missing and does not abort', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-vanished']);
  commitFile(repo, 'keep.txt', 'vanished\n', 'vanished');
  git(repo, ['checkout', 'develop']);
  const wt = mkdtempSync(path.join(tmpdir(), 'br-wt-'));
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  git(repo, ['worktree', 'add', wt, 'feat-vanished']);
  rmSync(wt, { recursive: true, force: true });
  const r = run(['--repo', repo]);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.worktree === wt);
  assert.ok(row, r.stdout);
  assert.match(row.evidence, /worktree-missing/);
  assert.equal(row.dirty, 'n/a');
});

function setOriginRef(repo, name, target) {
  const sha = git(repo, ['rev-parse', target]).trim();
  git(repo, ['update-ref', `refs/remotes/origin/${name}`, sha]);
}

test('default base promotes to origin/develop when local develop is strictly behind', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-on-origin']);
  commitFile(repo, 'landed-remote.txt', 'on-origin\n', 'landed on origin/develop');
  // Advance origin/develop while local develop stays behind.
  setOriginRef(repo, 'develop', 'feat-on-origin');
  git(repo, ['checkout', 'develop']);
  git(repo, ['checkout', '-b', 'feat-still-open']);
  commitFile(repo, 'open.txt', 'still-open\n', 'unmerged delta');
  git(repo, ['checkout', 'develop']);

  const r = run(['--repo', repo]);
  assert.equal(r.status, 0, r.stderr);
  const { rows } = parseTsv(r.stdout);
  const landed = rows.find(x => x.ref === 'feat-on-origin');
  const open = rows.find(x => x.ref === 'feat-still-open');
  assert.ok(landed, r.stdout);
  assert.equal(landed.merged, 'ancestor');
  assert.equal(landed.suggest, '');
  assert.ok(open, r.stdout);
  assert.equal(open.merged, 'no');
  assert.equal(open.suggest, 'c?');
  assert.match(r.stderr, /origin\/develop/);
});

test('explicit --base develop is respected even when origin/develop is ahead', t => {
  const repo = initRepo(t);
  git(repo, ['checkout', '-b', 'feat-on-origin']);
  commitFile(repo, 'landed-remote.txt', 'on-origin\n', 'landed on origin/develop');
  setOriginRef(repo, 'develop', 'feat-on-origin');
  git(repo, ['checkout', 'develop']);

  const r = run(['--repo', repo, '--base', 'develop']);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.ref === 'feat-on-origin');
  assert.ok(row, r.stdout);
  assert.equal(row.merged, 'no');
  assert.equal(row.suggest, 'c?');
  assert.match(r.stderr, /behind origin\/develop/);
});

test('default base falls back to origin/develop when local develop is absent and --include-remote excludes base and origin/main', t => {
  const repo = initRepo(t);
  setOriginRef(repo, 'develop', 'develop');
  setOriginRef(repo, 'main', 'develop');
  git(repo, ['checkout', '-b', 'feat-remote-only']);
  commitFile(repo, 'remote-only.txt', 'remote\n', 'remote only');
  setOriginRef(repo, 'feat-remote-only', 'feat-remote-only');
  git(repo, ['checkout', 'develop']);
  git(repo, ['branch', '-D', 'feat-remote-only']);
  git(repo, ['checkout', '-b', 'feat-unmerged']);
  commitFile(repo, 'unmerged.txt', 'open\n', 'unmerged');
  git(repo, ['branch', '-D', 'develop']);

  const r = run(['--repo', repo, '--include-remote']);
  assert.equal(r.status, 0, r.stderr);
  const { rows } = parseTsv(r.stdout);
  assert.equal(rows.find(x => x.ref === 'origin/develop'), undefined, r.stdout);
  assert.equal(rows.find(x => x.ref === 'origin/main'), undefined, r.stdout);
  const localOpen = rows.find(x => x.ref === 'feat-unmerged');
  const remoteOpen = rows.find(x => x.ref === 'origin/feat-remote-only');
  assert.ok(localOpen, r.stdout);
  assert.equal(localOpen.suggest, 'c?');
  assert.ok(remoteOpen, r.stdout);
  assert.equal(remoteOpen.suggest, 'c?');
});

test('default base stays local develop when local develop is ahead of origin/develop', t => {
  const repo = initRepo(t);
  setOriginRef(repo, 'develop', 'develop');
  git(repo, ['checkout', '-b', 'feat-local-landed']);
  commitFile(repo, 'local-landed.txt', 'local\n', 'local landed');
  git(repo, ['checkout', 'develop']);
  git(repo, ['merge', '--no-ff', 'feat-local-landed', '-m', 'merge locally']);

  const r = run(['--repo', repo]);
  assert.equal(r.status, 0, r.stderr);
  const row = parseTsv(r.stdout).rows.find(x => x.ref === 'feat-local-landed');
  assert.ok(row, r.stdout);
  assert.equal(row.merged, 'ancestor');
  assert.equal(row.suggest, '');
});
