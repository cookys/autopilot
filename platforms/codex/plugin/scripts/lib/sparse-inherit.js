#!/usr/bin/env node
'use strict';

// sparse-inherit.js - what a NEW dispatch worktree leaves out, and how big the rest is
// (Fleet-Task 01MAKH3E6S3Z1SYHRTVNGGT229).
//
//   node scripts/lib/sparse-inherit.js plan --cwd <dir> --base <commit> --brief <file>
//     [--config <file>] [--need <json array>] [--excluded <json array>] [--no-inherit]
//
// Two answers from ONE `git ls-tree -r -l` of the commit the worktree starts from:
//
// 1. Inherited exclusions. Without --no-inherit, and when the source checkout is sparse, a
//    top-level directory none of whose files the source's own rules check out is a candidate
//    (`git sparse-checkout check-rules` answers, so cone and no-cone need no parsing here).
//    A directory the source checks out in part is never a candidate: it comes back whole.
//    A directory named by --need, a brief `need_dir:` line or a brief SCOPE path is dropped.
//    The rest is inherited only when it adds up to sparse_inherit_min_mb (config, default 500,
//    0 = never); otherwise the caller restores a full checkout, so an edit outside the source's
//    range still reaches the commit.
// 2. Checkout estimate: bytes of every file that will be written. An LFS pointer counts as the
//    size it names. Nothing is fetched (GIT_NO_LAZY_FETCH=1): a blob that is not local is counted
//    as unknown, never as zero bytes that look measured.
//
// Output, one value per line: excluded dirs (JSON), source (inherited|none), reason, estimated
// bytes, number of files of unknown size. Exit 0 with an answer, 1 when git failed, 2 usage.
// The caller treats a failure as "full checkout, no estimate".

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { parseScopeFromBrief } = require('./write-scope.js');

const DEFAULT_MIN_MB = 500;
const MIB = 1024 * 1024;
const LFS_POINTER_MAX = 1024;
const LFS_VERSION_RE = /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\//;

const strip = (p) => String(p).replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');

function git(cwd, args, input) {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[k];
  const r = spawnSync('git', ['-C', cwd, ...args], { env, input, timeout: 60000, maxBuffer: 1024 * MIB });
  if (r.error || r.status !== 0) {
    throw new Error(`git ${args[0]} ${args[1] || ''} failed: ${r.error ? r.error.message : String(r.stderr).trim().slice(0, 200)}`);
  }
  return r.stdout;
}

// Paths stay latin1 (one char per byte) so any file name survives the round trip through git.
function listTree(cwd, commit) {
  const files = [];
  for (const row of git(cwd, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit]).toString('latin1').split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [, type, oid, size] = row.slice(0, tab).split(/ +/);
    const path = row.slice(tab + 1);
    const slash = path.indexOf('/');
    files.push({
      path,
      top: slash < 0 ? null : path.slice(0, slash),
      oid,
      // A gitlink writes no bytes here; "BAD" is a blob this clone does not have.
      size: type !== 'blob' ? 0 : /^\d+$/.test(size) ? Number(size) : null,
    });
  }
  return files;
}

function readBlobs(cwd, oids, onBlob) {
  if (!oids.length) return;
  const out = git(cwd, ['cat-file', '--batch'], `${oids.join('\n')}\n`);
  for (let at = 0; at < out.length;) {
    const eol = out.indexOf(10, at);
    const [oid, type, size] = out.toString('latin1', at, eol).split(' ');
    at = eol + 1;
    if (type === 'missing') continue;
    onBlob(oid, out.toString('latin1', at, at + Number(size)));
    at += Number(size) + 1;
  }
}

// Replace the size of every LFS pointer with the size it names. A tree without an LFS
// attribute costs no blob read beyond its .gitattributes files.
function resolveLfs(cwd, files) {
  const attrs = files.filter((f) => f.size && /(?:^|\/)\.gitattributes$/.test(f.path));
  let lfs = false;
  readBlobs(cwd, [...new Set(attrs.map((f) => f.oid))], (oid, text) => { if (/\bfilter=lfs\b/.test(text)) lfs = true; });
  if (!lfs) return;
  const real = new Map();
  const small = new Set(files.filter((f) => f.size && f.size < LFS_POINTER_MAX).map((f) => f.oid));
  readBlobs(cwd, [...small], (oid, text) => {
    const m = LFS_VERSION_RE.test(text) && /^size (\d+)$/m.exec(text);
    if (m) real.set(oid, Number(m[1]));
  });
  for (const f of files) if (real.has(f.oid)) f.size = real.get(f.oid);
}

function minMb(configFile) {
  let text = '';
  try { text = fs.readFileSync(configFile, 'utf8'); } catch { return DEFAULT_MIN_MB; }
  const rows = text.split(/\r?\n/).filter((l) => /^sparse_inherit_min_mb:/.test(l));
  if (!rows.length) return DEFAULT_MIN_MB;
  const m = rows.length === 1 && /^sparse_inherit_min_mb:\s*(\d{1,9})\s*$/.exec(rows[0]);
  if (m) return Number(m[1]);
  process.stderr.write(`dispatch-hetero: warning: invalid sparse_inherit_min_mb; using ${DEFAULT_MIN_MB}\n`);
  return DEFAULT_MIN_MB;
}

// A name the dispatcher's `!/dir/` pattern and its line-based readers cannot carry exactly.
function utf8Name(top) {
  const raw = Buffer.from(top, 'latin1');
  const name = raw.toString('utf8');
  return Buffer.from(name, 'utf8').equals(raw) && !/[\\*?[\]\x00-\x1f"]/.test(name) && !/\s$/.test(name) ? name : null;
}

function inherit(cwd, files, o) {
  const none = (reason) => ({ dirs: [], reason });
  if (o['no-inherit']) return none('not_applicable');
  // `config --get` exits 1 for an unset key, which is an answer here, not a failure.
  let sparse = '';
  try { sparse = git(cwd, ['config', '--type=bool', '--get', 'core.sparseCheckout']).toString().trim(); } catch { /* unset */ }
  if (sparse !== 'true') return none('source_not_sparse');
  const min = minMb(o.config);
  if (min === 0) return none('inherit_disabled');

  const text = fs.readFileSync(o.brief, 'utf8');
  const needs = text.split(/\r?\n/).map((l) => /^\s*need_dir:\s*(.*?)\s*$/.exec(l)).filter(Boolean).map((m) => strip(m[1]));
  for (const n of needs) {
    const prefix = `${Buffer.from(n, 'utf8').toString('latin1')}/`;
    if (!n || !files.some((f) => f.path.startsWith(prefix))) {
      process.stderr.write('dispatch-hetero: warning: invalid need_dir in brief; using full checkout\n');
      return none('invalid_need_dir');
    }
  }
  const wanted = new Set([...JSON.parse(o.need || '[]'), ...needs, ...(parseScopeFromBrief(text) || [])]
    .map((p) => strip(p).split('/')[0]));

  const kept = new Set(git(cwd, ['sparse-checkout', 'check-rules', '-z'],
    Buffer.from(files.map((f) => `${f.path}\0`).join(''), 'latin1')).toString('latin1').split('\0'));
  const tops = new Map();
  for (const f of files) {
    if (f.top === null) continue;
    const t = tops.get(f.top) || { in: 0, out: 0, bytes: 0, unknown: 0 };
    if (kept.has(f.path)) t.in++; else t.out++;
    if (f.size === null) t.unknown++; else t.bytes += f.size;
    tops.set(f.top, t);
  }
  const dirs = [];
  let bytes = 0; let unknown = 0; let partial = 0; let restored = 0;
  for (const [top, t] of tops) {
    if (!t.out) continue;
    const name = utf8Name(top);
    if (t.in || name === null) { partial++; continue; }
    if (wanted.has(name)) { restored++; continue; }
    dirs.push(name); bytes += t.bytes; unknown += t.unknown;
  }
  const note = `${partial ? `; ${partial} partly checked out dirs restored` : ''}${restored ? `; ${restored} dirs restored for the brief` : ''}`;
  if (!dirs.length) return none(`no_whole_dir_to_exclude${note}`);
  if (bytes < min * MIB) {
    return none(unknown ? `size_unknown: ${unknown} files not in this clone${note}`
      : `below_threshold: ${Math.floor(bytes / MIB)} MB < ${min} MB${note}`);
  }
  return { dirs, reason: `inherited: ${Math.floor(bytes / MIB)} MB left out${note}` };
}

function main(argv) {
  const o = {};
  if (argv.shift() !== 'plan') return 2;
  while (argv.length) {
    const a = argv.shift();
    if (a === '--no-inherit') { o['no-inherit'] = true; continue; }
    if (!['--cwd', '--base', '--brief', '--config', '--need', '--excluded'].includes(a) || !argv.length) return 2;
    o[a.slice(2)] = argv.shift();
  }
  if (!o.cwd || !o.base || !o.brief) return 2;
  const top = git(o.cwd, ['rev-parse', '--show-toplevel']).toString().replace(/\n$/, '');
  const files = listTree(top, o.base);
  resolveLfs(top, files);
  let answer;
  try {
    answer = inherit(top, files, o);
  } catch (e) {
    process.stderr.write(`dispatch-hetero: warning: cannot read the source sparse range (${e.message}); using full checkout\n`);
    answer = { dirs: [], reason: 'range_unreadable' };
  }
  const skip = [...answer.dirs, ...JSON.parse(o.excluded || '[]')].map((d) => `${Buffer.from(d, 'utf8').toString('latin1')}/`);
  let bytes = 0; let unknown = 0;
  for (const f of files) {
    if (f.top !== null && skip.some((d) => f.path.startsWith(d))) continue;
    if (f.size === null) unknown++; else bytes += f.size;
  }
  process.stdout.write(`${[JSON.stringify(answer.dirs), answer.dirs.length ? 'inherited' : 'none', answer.reason, bytes, unknown].join('\n')}\n`);
  return 0;
}

let code;
try { code = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`sparse-inherit: ${e.message}\n`); code = 1; }
if (code === 2) process.stderr.write('usage: sparse-inherit.js plan --cwd <dir> --base <commit> --brief <file> [--config <file>] [--need <json>] [--excluded <json>] [--no-inherit]\n');
process.exitCode = code;
