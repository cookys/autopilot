#!/usr/bin/env node
'use strict';

// branch-reconcile.js — read-only "did this ref land on base?" table.
// A tag that merely saves a tip does not count as landed.
//
// Usage:
//   node scripts/branch-reconcile.js --repo <path> [--base develop]
//        [--out <file.tsv>] [--patch-dir <dir>] [--include-remote] [--json]
//   When --base is omitted, uses origin/develop if local develop is absent or
//   strictly behind origin/develop; otherwise uses local develop.
//
// Exit: 0 ok, 2 bad args or repo missing, 3 base missing.
// Writes only --out and files under --patch-dir. Git is read-only.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const COLS = ['ref', 'worktree', 'tip', 'merged', 'unique_commits', 'files', 'fleet_task', 'last_commit_date', 'dirty', 'patch', 'suggest', 'evidence'];

// Well-known empty-tree object id: the diff base for worktrees whose HEAD
// (0000…) does not resolve, so their content is still captured as a patch.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function die(code, msg) {
  if (msg) process.stderr.write(msg + '\n');
  process.exit(code);
}

function parseArgs(argv) {
  const o = { repo: '', base: 'develop', baseExplicit: false, out: '', patchDir: '', includeRemote: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--include-remote') o.includeRemote = true;
    else if (a === '--json') o.json = true;
    else if (a === '--repo' || a === '--base' || a === '--out' || a === '--patch-dir') {
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) die(2, `missing value for ${a}`);
      i += 1;
      if (a === '--repo') o.repo = v;
      else if (a === '--base') { o.base = v; o.baseExplicit = true; }
      else if (a === '--out') o.out = v;
      else o.patchDir = v;
    } else die(2, `unknown argument: ${a}`);
  }
  if (!o.repo) die(2, 'missing --repo');
  return o;
}

function git(repo, args, ok) {
  const r = spawnSync('git', ['-C', repo, ...args], {
    maxBuffer: 64 * 1024 * 1024,
  });
  const status = r.status === null ? 1 : r.status;
  if (ok && !ok.includes(status)) {
    die(2, (r.stderr || r.stdout || Buffer.from(`git failed ${args[0]}`)).toString('utf8').trim());
  }
  return { status, stdout: r.stdout || Buffer.alloc(0), stderr: r.stderr || Buffer.alloc(0) };
}

function gitText(repo, args) {
  return git(repo, args, [0]).stdout.toString('utf8');
}

function lines(s) {
  return s.split('\n').filter(l => l.length > 0);
}

function sha16(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

function safeName(name) {
  return name.replace(/[^A-Za-z0-9._-]+/g, '_');
}

function listWorktrees(repo) {
  const text = gitText(repo, ['worktree', 'list', '--porcelain']);
  const records = [];
  let cur = null;
  for (const line of text.split('\n')) {
    if (line === '') {
      if (cur) records.push(cur);
      cur = null;
      continue;
    }
    if (!cur) cur = {};
    const sp = line.indexOf(' ');
    if (sp === -1) cur[line] = true;
    else cur[line.slice(0, sp)] = line.slice(sp + 1);
  }
  if (cur) records.push(cur);
  return records;
}

function shortBranch(refname) {
  if (!refname) return '';
  return refname.replace(/^refs\/heads\//, '');
}

function prefixReason(name) {
  const n = name.replace(/^origin\//, '');
  if (n.startsWith('archive/')) return 'prefix:archive/';
  if (n.startsWith('wip')) return 'prefix:wip';
  if (n.startsWith('tmp')) return 'prefix:tmp';
  return '';
}

function cherryLines(repo, base, ref) {
  return lines(gitText(repo, ['cherry', base, ref])).map(line => {
    const [mark, sha] = line.split(/\s+/);
    return { mark, sha };
  });
}

function filesOf(repo, shas) {
  const seen = new Set();
  const out = [];
  for (const sha of shas) {
    for (const f of lines(gitText(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', sha]))) {
      if (!seen.has(f)) {
        seen.add(f);
        out.push(f);
      }
    }
  }
  return out;
}

function formatFiles(files) {
  if (files.length <= 20) return files.join(';');
  return files.slice(0, 20).join(';') + `;…(+${files.length - 20})`;
}

function fleetTasks(repo, shas) {
  const seen = new Set();
  const out = [];
  for (const sha of shas) {
    const body = gitText(repo, ['log', '-1', '--format=%B', sha]);
    for (const line of body.split('\n')) {
      const m = /^Fleet-Task:\s*(.+?)\s*$/.exec(line);
      if (m && !seen.has(m[1])) {
        seen.add(m[1]);
        out.push(m[1]);
      }
    }
  }
  return out.join(';');
}

function absentOnBase(repo, base, file) {
  const r = git(repo, ['cat-file', '-e', `${base}:${file}`], [0, 1, 128]);
  return r.status !== 0;
}

function deletedOnBase(repo, base, file) {
  if (!absentOnBase(repo, base, file)) return false;
  const seen = gitText(repo, ['log', '-1', '--format=%H', base, '--', file]).trim();
  return seen.length > 0;
}

function sameContent(repo, base, tip, files) {
  if (files.length === 0) return false;
  const r = git(repo, ['diff', '--quiet', base, tip, '--', ...files], [0, 1, 128]);
  return r.status === 0;
}

function isAncestor(repo, tip, base) {
  return git(repo, ['merge-base', '--is-ancestor', tip, base], [0, 1]).status === 0;
}

function classify(repo, base, ref) {
  const tipFull = gitText(repo, ['rev-parse', ref]).trim();
  const tip = tipFull.slice(0, 12);
  const date = gitText(repo, ['log', '-1', '--format=%cs', ref]).trim();
  let merged;
  if (isAncestor(repo, tipFull, base)) merged = 'ancestor';
  const cherry = cherryLines(repo, base, ref);
  const unique = cherry.filter(c => c.mark === '+').map(c => c.sha);
  if (!merged) {
    merged = unique.length === 0 ? 'cherry-equivalent' : 'no';
  }
  const files = filesOf(repo, unique);
  const row = {
    tip,
    merged,
    unique_commits: String(merged === 'ancestor' || merged === 'cherry-equivalent' ? 0 : unique.length),
    files: formatFiles(files),
    fleet_task: fleetTasks(repo, unique),
    last_commit_date: date,
    suggest: '',
    evidence: '',
  };
  if (merged !== 'no') return row;
  // `git cherry` already marks with + only the commits whose patch-id has no
  // match on base since the merge-base, so no separate patch-id scan is needed
  // (a full scan of base history spawned two processes per base commit).
  if (sameContent(repo, base, tipFull, files)) {
    row.suggest = 'a?';
    row.evidence = 'same-content';
    return row;
  }
  const reasons = [];
  if (files.length > 0 && files.every(f => deletedOnBase(repo, base, f))) reasons.push('deleted-on-base');
  const pref = prefixReason(ref);
  if (pref) reasons.push(pref);
  if (reasons.length) {
    row.suggest = 'b?';
    row.evidence = reasons.join(';');
  } else {
    row.suggest = 'c?';
  }
  return row;
}

function dirtyArtifacts(repoWt, name, patchDir, diffBase) {
  const diff = git(repoWt, ['diff', diffBase || 'HEAD'], [0]);
  const untracked = git(repoWt, ['ls-files', '--others', '--exclude-standard'], [0]);
  const isDirty = diff.stdout.length > 0 || untracked.stdout.length > 0;
  if (!isDirty) return { dirty: 'no', patch: '' };
  if (!patchDir) return { dirty: 'yes', patch: '' };
  fs.mkdirSync(patchDir, { recursive: true });
  const base = safeName(name);
  const patchPath = path.resolve(patchDir, base + '.patch');
  const untrackedPath = path.resolve(patchDir, base + '.untracked.txt');
  fs.writeFileSync(patchPath, diff.stdout);
  fs.writeFileSync(untrackedPath, untracked.stdout);
  return {
    dirty: 'yes',
    patch: `${patchPath}:${sha16(diff.stdout)};${untrackedPath}:${sha16(untracked.stdout)}`,
  };
}

function revCommit(repo, ref) {
  const r = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], [0, 1]);
  return r.status === 0 ? r.stdout.toString('utf8').trim() : '';
}

function resolveBase(repo, args) {
  if (args.baseExplicit) {
    const sha = revCommit(repo, args.base);
    if (!sha) die(3, `base not found: ${args.base}`);
    if (args.base === 'develop') {
      const remoteSha = revCommit(repo, 'origin/develop');
      if (remoteSha && sha !== remoteSha && isAncestor(repo, sha, remoteSha)) {
        process.stderr.write(`branch-reconcile: warning: local develop (${sha.slice(0, 12)}) is behind origin/develop (${remoteSha.slice(0, 12)}); pass --base origin/develop to reconcile against remote\n`);
      }
    }
    return args.base;
  }
  const localSha = revCommit(repo, 'develop');
  const remoteSha = revCommit(repo, 'origin/develop');
  if (localSha && remoteSha && localSha !== remoteSha) {
    if (isAncestor(repo, localSha, remoteSha)) {
      process.stderr.write(`branch-reconcile: local develop (${localSha.slice(0, 12)}) is behind origin/develop (${remoteSha.slice(0, 12)}); using origin/develop as base\n`);
      return 'origin/develop';
    }
    if (!isAncestor(repo, remoteSha, localSha)) {
      process.stderr.write(`branch-reconcile: warning: local develop (${localSha.slice(0, 12)}) diverged from origin/develop (${remoteSha.slice(0, 12)}); using develop\n`);
    }
  }
  if (localSha) return 'develop';
  if (remoteSha) {
    process.stderr.write(`branch-reconcile: local develop absent; using origin/develop (${remoteSha.slice(0, 12)}) as base\n`);
    return 'origin/develop';
  }
  die(3, `base not found: ${args.base}`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.repo) || !fs.statSync(args.repo).isDirectory()) die(2, 'repo not found');
  const probe = git(args.repo, ['rev-parse', '--is-inside-work-tree'], [0, 128]);
  if (probe.status !== 0 || probe.stdout.toString('utf8').trim() !== 'true') die(2, 'repo not found');
  const base = resolveBase(args.repo, args);
  const baseShort = gitText(args.repo, ['rev-parse', '--abbrev-ref', base]).trim();

  const locals = lines(gitText(args.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']))
    .filter(n => n !== baseShort && n !== 'main' && n !== 'master' && n !== base);

  const wts = listWorktrees(args.repo);
  const linked = wts.slice(1);
  const byBranch = new Map();
  for (const wt of linked) {
    const b = shortBranch(wt.branch || '');
    if (b) byBranch.set(b, wt.worktree);
  }

  const targets = [];
  const seenRef = new Set();
  for (const name of locals) {
    seenRef.add(name);
    targets.push({ ref: name, worktree: byBranch.get(name) || '', rev: name });
  }
  for (const wt of linked) {
    const b = shortBranch(wt.branch || '');
    if (b && seenRef.has(b)) continue;
    const ref = b || '';
    targets.push({ ref, worktree: wt.worktree, rev: wt.HEAD });
  }
  if (args.includeRemote) {
    const remote = lines(gitText(args.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin']));
    const localSet = new Set(lines(gitText(args.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])));
    for (const name of remote) {
      if (name === 'origin' || name.endsWith('/HEAD')) continue;
      if (name === base || name === baseShort) continue;
      const local = name.replace(/^origin\//, '');
      if (local === 'main' || local === 'master') continue;
      if (localSet.has(local)) continue;
      targets.push({ ref: name, worktree: '', rev: name });
    }
  }

  const rows = targets.map(t => {
    const tipOk = git(args.repo, ['rev-parse', '--verify', '--quiet', `${t.rev}^{commit}`], [0, 1, 128]).status === 0;
    // A worktree on an unborn or deleted branch reports HEAD 0000…: list it, never die on it.
    const cls = tipOk ? classify(args.repo, base, t.rev) : {
      tip: '', merged: 'no', unique_commits: '', files: '', fleet_task: '',
      last_commit_date: '', suggest: 'c?', evidence: 'tip-missing',
    };
    let dirty = 'n/a';
    let patch = '';
    if (t.worktree && fs.existsSync(t.worktree)) {
      const label = t.ref || path.basename(t.worktree);
      // A tip-missing worktree has no resolvable HEAD to diff against, so its
      // content is diffed against the empty tree and captured as a patch.
      const d = dirtyArtifacts(t.worktree, label, args.patchDir, tipOk ? 'HEAD' : EMPTY_TREE);
      dirty = d.dirty;
      patch = d.patch;
    } else if (t.worktree) {
      // Porcelain still lists the worktree (prunable) but its directory is
      // gone from disk: record it on the row and keep going.
      cls.evidence = cls.evidence ? `${cls.evidence};worktree-missing` : 'worktree-missing';
    }
    return {
      ref: t.ref,
      worktree: t.worktree,
      tip: cls.tip,
      merged: cls.merged,
      unique_commits: cls.unique_commits,
      files: cls.files,
      fleet_task: cls.fleet_task,
      last_commit_date: cls.last_commit_date,
      dirty,
      patch,
      suggest: cls.suggest,
      evidence: cls.evidence,
    };
  });
  rows.sort((a, b) => (a.ref || '').localeCompare(b.ref || '') || a.worktree.localeCompare(b.worktree));

  const summary = {
    total: rows.length,
    merged: rows.filter(r => r.merged === 'ancestor' || r.merged === 'cherry-equivalent').length,
    'a?': rows.filter(r => r.suggest === 'a?').length,
    'b?': rows.filter(r => r.suggest === 'b?').length,
    'c?': rows.filter(r => r.suggest === 'c?').length,
    dirty: rows.filter(r => r.dirty === 'yes').length,
  };
  const tsv = [COLS.join('\t'), ...rows.map(r => COLS.map(c => r[c]).join('\t'))].join('\n') + '\n';
  if (args.out) fs.writeFileSync(args.out, tsv);
  if (args.json) {
    process.stdout.write(JSON.stringify([...rows, summary]) + '\n');
  } else {
    const line = `total=${summary.total} merged=${summary.merged} a?=${summary['a?']} b?=${summary['b?']} c?=${summary['c?']} dirty=${summary.dirty}`;
    process.stdout.write(tsv + line + '\n');
  }
}

main();
