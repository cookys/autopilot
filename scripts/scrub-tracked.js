#!/usr/bin/env node
'use strict';
/*
 * scrub-tracked.js — apply the personal-data redactor to every tracked file
 * in the working tree. Dry-run unless --apply. Never touches git history,
 * the index, or refs, and never prints a matched value.
 *
 *   node scripts/scrub-tracked.js [--apply] [--root DIR] [--registry FILE] [--json]
 *
 * Files come from `git ls-files -z -s` (tracked paths only, including evidence/
 * and every _archive/ directory). Content is the working-tree bytes.
 *
 * Rewritten categories: home_path, tmp_claude_path, run_user_path, host,
 * private_ip, email. A registry (path, category) entry and a TREE_EXEMPT_FILES
 * sha256 pin (shared with leak-guard.js) are left as is.
 *
 * Reported as manual and never rewritten: secret, env_file, a hit inside a
 * symlink target, a hit in a tracked path name, and a hit in a file that is
 * not valid UTF-8. Binary files (a NUL byte) are skipped and counted.
 *
 * --apply refuses (exit 2, no writes) when the host list file is missing.
 * Writes go through a temp file and rename, preserving mode bits.
 *
 * Exit: 0 dry-run or apply finished | 2 usage, git failure, bad registry, or
 *       --apply with no host list.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const patterns = require('./lib/personal-data-patterns');
const leakGuard = require('./leak-guard');

const REWRITABLE = ['home_path', 'tmp_claude_path', 'run_user_path', 'host', 'private_ip', 'email'];
const BUCKETS = ['evidence', 'archive', 'other'];
const MANUAL_CATS = patterns.CATEGORIES.slice();

function fail(code, msg) {
  process.stderr.write(`scrub-tracked: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const o = { apply: false, root: process.cwd(), registry: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a === '--root') {
      o.root = argv[++i];
      if (!o.root) fail(2, '--root needs a directory');
    } else if (a === '--registry') {
      o.registry = argv[++i];
      if (!o.registry) fail(2, '--registry needs a file');
    } else if (a === '--json') o.json = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write('usage: scrub-tracked.js [--apply] [--root DIR] [--registry FILE] [--json]\n');
      process.exit(0);
    } else fail(2, 'unknown argument');
  }
  return o;
}

function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, maxBuffer: 1024 * 1024 * 1024 });
  if (r.error) fail(2, `git failed: ${r.error.message}`);
  if (r.status !== 0) fail(2, `git exited ${r.status}`);
  return r.stdout;
}

function lineNo(text, index) {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function bucketOf(file) {
  const parts = file.split('/');
  if (parts.includes('evidence')) return 'evidence';
  if (parts.includes('_archive')) return 'archive';
  return 'other';
}

function pathHasHit(file) {
  return patterns.findAll(file).length > 0;
}

function safePath(file) {
  return !pathHasHit(file);
}

function emptyCounts() {
  const byCategory = {};
  for (const c of REWRITABLE) byCategory[c] = { files: new Set(), lines: new Set() };
  const byBucket = {};
  for (const b of BUCKETS) byBucket[b] = { files: new Set(), lines: new Set() };
  const manual = {};
  for (const c of MANUAL_CATS) manual[c] = 0;
  return {
    files: new Set(),
    lines: new Set(),
    byCategory,
    byBucket,
    binary: 0,
    manual,
    locations: [],
  };
}

function addRewritable(counts, file, line, category) {
  const b = bucketOf(file);
  const lineKey = `${file}\0${line}`;
  counts.files.add(file);
  counts.lines.add(lineKey);
  counts.byCategory[category].files.add(file);
  counts.byCategory[category].lines.add(lineKey);
  counts.byBucket[b].files.add(file);
  counts.byBucket[b].lines.add(lineKey);
}

function addManual(counts, category, file, line) {
  counts.manual[category] = (counts.manual[category] || 0) + 1;
  if ((category === 'secret' || category === 'env_file') && safePath(file)) {
    counts.locations.push({ category, file, line });
  }
}

function writeAtomic(file, text, mode) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.scrub-${process.pid}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', mode & 0o777);
    fs.writeFileSync(fd, Buffer.from(text, 'utf8'));
    fs.fchmodSync(fd, mode & 0o7777);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) { /* closed or never open */ }
    }
    try { fs.unlinkSync(tmp); } catch (_) { /* nothing to clean */ }
    throw e;
  }
}

function classifyText(counts, file, text, rewriteCats, canRewrite) {
  const hits = patterns.findAll(text);
  const seenLine = new Set();
  for (const h of hits) {
    if (leakExempt(counts, file, h.category)) continue;
    const line = lineNo(text, h.index);
    if (canRewrite && rewriteCats.has(h.category)) {
      const k = `${h.category}\0${line}`;
      if (seenLine.has(k)) continue;
      seenLine.add(k);
      addRewritable(counts, file, line, h.category);
    } else addManual(counts, h.category, file, line);
  }
}

function leakExempt(counts, file, category) {
  return counts.exempt.has(`${file}\0${category}`);
}

function scanFile(counts, root, file, pinnedSha) {
  const abs = path.join(root, file);
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch (e) {
    fail(2, safePath(file) ? `unreadable tracked file ${file} (${e.code || 'error'})` : 'unreadable tracked file');
  }
  if (st.isSymbolicLink()) {
    if (pinnedSha) {
      const targetBuf = Buffer.from(fs.readlinkSync(abs));
      const sha = crypto.createHash('sha256').update(targetBuf).digest('hex');
      if (sha === pinnedSha) return;
    }
    const target = fs.readlinkSync(abs);
    classifyText(counts, file, target, new Set(), false);
    return;
  }
  if (!st.isFile()) return;
  const buf = fs.readFileSync(abs);
  if (pinnedSha && crypto.createHash('sha256').update(buf).digest('hex') === pinnedSha) return;
  if (buf.includes(0)) {
    counts.binary++;
    return;
  }
  const pathUnsafe = pathHasHit(file);
  const envFile = patterns.isEnvFileName(file);
  let validUtf8 = true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_) {
    validUtf8 = false;
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  const canRewrite = validUtf8 && !pathUnsafe && !envFile;
  const rewriteCats = new Set(REWRITABLE.filter((c) => !leakExempt(counts, file, c)));
  if (envFile && !leakExempt(counts, file, 'env_file')) addManual(counts, 'env_file', file, 0);
  if (pathUnsafe) {
    for (const h of patterns.findAll(file)) {
      if (!leakExempt(counts, file, h.category)) addManual(counts, h.category, file, 0);
    }
  }
  classifyText(counts, file, text, rewriteCats, canRewrite);
  if (canRewrite && counts.files.has(file)) {
    counts.pending.push({ abs, text, mode: st.mode, rewriteCats });
  }
}

function project(counts, apply) {
  const cat = {};
  for (const c of REWRITABLE) {
    cat[c] = { files: counts.byCategory[c].files.size, lines: counts.byCategory[c].lines.size };
  }
  const bucket = {};
  for (const b of BUCKETS) {
    bucket[b] = { files: counts.byBucket[b].files.size, lines: counts.byBucket[b].lines.size };
  }
  const manual = {};
  for (const c of MANUAL_CATS) manual[c] = counts.manual[c] || 0;
  return {
    mode: apply ? 'apply' : 'dry-run',
    rewritable: { files: counts.files.size, lines: counts.lines.size, by_category: cat, by_bucket: bucket },
    binary_skipped: counts.binary,
    manual: { by_category: manual, locations: counts.locations },
  };
}

function printText(report) {
  const lines = [];
  lines.push(`mode ${report.mode}`);
  lines.push(`rewritable_files ${report.rewritable.files}`);
  lines.push(`rewritable_lines ${report.rewritable.lines}`);
  for (const c of REWRITABLE) {
    const row = report.rewritable.by_category[c];
    lines.push(`category ${c} files ${row.files} lines ${row.lines}`);
  }
  for (const b of BUCKETS) {
    const row = report.rewritable.by_bucket[b];
    lines.push(`bucket ${b} files ${row.files} lines ${row.lines}`);
  }
  lines.push(`binary_skipped ${report.binary_skipped}`);
  for (const c of MANUAL_CATS) lines.push(`manual ${c} ${report.manual.by_category[c]}`);
  for (const loc of report.manual.locations) lines.push(`location ${loc.category} ${loc.file}:${loc.line}`);
  process.stdout.write(lines.join('\n') + '\n');
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const topRaw = git(o.root, ['rev-parse', '--show-toplevel']);
  const root = topRaw.toString('utf8').trim();
  if (o.apply && !fs.existsSync(patterns.hostsFilePath())) fail(2, 'host list missing; --apply refused');
  const registry = o.registry ? path.resolve(o.registry) : path.join(root, leakGuard.DEFAULT_REGISTRY);
  const exempt = leakGuard.loadRegistry(registry, root);
  let treeExempt;
  try {
    treeExempt = leakGuard.loadTreeExemptMap();
  } catch (e) {
    fail(2, 'tree exempt list failed');
  }
  try {
    patterns.rules();
  } catch (e) {
    fail(2, 'host list unusable');
  }
  const counts = emptyCounts();
  counts.exempt = exempt;
  counts.pending = [];
  const listed = git(root, ['ls-files', '-z', '-s']);
  let i = 0;
  while (i < listed.length) {
    const z = listed.indexOf(0, i);
    const end = z < 0 ? listed.length : z;
    const rec = listed.subarray(i, end).toString('utf8');
    i = end + 1;
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const file = rec.slice(tab + 1);
    if (!file || file.split('/').includes('..')) continue;
    scanFile(counts, root, file, treeExempt.get(file) || null);
  }
  if (o.apply) {
    for (const job of counts.pending) {
      const { text } = patterns.redact(job.text, job.rewriteCats);
      if (text !== job.text && true /* scrub-tracked-replace-gate */) writeAtomic(job.abs, text, job.mode);
    }
  }
  const report = project(counts, o.apply);
  if (o.json) process.stdout.write(JSON.stringify(report) + '\n');
  else printText(report);
  process.exit(0);
}

if (require.main === module) main();

module.exports = { REWRITABLE, bucketOf };
