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
 * private_ip, email. A file is rewritten only when its path has an evidence or
 * _archive directory segment, its extension is a plain-text one (json, jsonl, txt, md, log, ...),
 * it is not a shell file (.sh/.bash/.zsh, or any "#!" first line), and its mode is not executable.
 * Every other file with those hits stays byte-identical and is counted as
 * manual_code (files and lines only). Rewritable counts are exactly what
 * --apply would change. A registry (path, category) entry and a
 * TREE_EXEMPT_FILES sha256 pin (shared with leak-guard.js) are left as is.
 *
 * Reported as manual and never rewritten: secret, env_file, a hit inside a
 * symlink target, a hit in a tracked path name (including a binary file or a
 * symlink), and a hit in a file that is not valid UTF-8. Binary files (a NUL
 * byte) are not rewritten; they are counted, and a path-name hit is still manual.
 *
 * --apply refuses (exit 2, no writes) when the host list file is missing.
 * Writes go through an exclusively created temp file (flag wx, random suffix)
 * and rename, preserving mode bits. A leading UTF-8 BOM is kept. Errors print
 * a fixed label and an error code, plus the repo-relative path only when that
 * path itself has no hit.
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
// Negative-control mutant flips this to false; --apply then rewrites nothing.
const REPLACE_ON = true;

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
  if (r.error) fail(2, `git failed (${r.error.code || 'error'})`);
  if (r.status !== 0) fail(2, `git exited (${r.status === null ? (r.signal || 'error') : r.status})`);
  return r.stdout;
}

function failIo(file, code, label) {
  const c = code || 'error';
  fail(2, safePath(file) ? `${label} ${file} (${c})` : `${label} (${c})`);
}

function lineNo(text, index) {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function bucketOf(file) {
  const parts = file.split('/').slice(0, -1); // directory segments only, never the file name
  if (parts.includes('evidence')) return 'evidence';
  if (parts.includes('_archive')) return 'archive';
  return 'other';
}

function shellExtension(file) {
  const base = file.slice(file.lastIndexOf('/') + 1);
  return ['.sh', '.bash', '.zsh', '.ksh', '.dash', '.csh', '.fish'].some((e) => base.endsWith(e));
}

// Conservative: any "#!" first line means the interpreter cannot be known to be
// harmless (dash, ksh, env -S bash ...), so the file is never a historical record.
function hasShebang(text) {
  let line = text;
  if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
  return line.startsWith('#!');
}

function isHistoricalRecord(file, text, mode) {
  const bucket = bucketOf(file);
  if (bucket !== 'evidence' && bucket !== 'archive') return false;
  if (shellExtension(file) || !plainTextExtension(file) || hasShebang(text)) return false;
  if ((mode & 0o111) !== 0) return false;
  return true;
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
    manualCode: { files: new Set(), lines: new Set() },
    locations: [],
  };
}

function addManualCode(counts, file, line) {
  counts.manualCode.files.add(file);
  counts.manualCode.lines.add(`${file}\0${line}`);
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

// True when the real path of the file's parent directory is the repository root
// or inside it. A swapped parent (a symlink to somewhere else) fails this.
function insideRoot(counts, abs) {
  let dir;
  try {
    dir = fs.realpathSync(path.dirname(abs));
  } catch (_) {
    return false;
  }
  const realRoot = counts.realRoot;
  const under = (d, top) => d === top || d.startsWith(top.endsWith(path.sep) ? top : top + path.sep);
  if (counts.gitDirs.some((g) => under(dir, g))) return false; // never read or write Git metadata
  return under(dir, realRoot);
}

// A file is rewritten only when its extension says it is plain text. Anything else (no extension, a dotfile,
// an image, a document, a database, any format not listed) is left byte-identical and counted as manual:
// a replacement changes byte counts, which corrupts formats that carry offsets or lengths.
const TEXT_EXT = new Set(['json', 'jsonl', 'txt', 'md', 'log', 'out', 'err', 'exit', 'stdout', 'stderr', 'diff', 'patch',
  'tsv', 'csv', 'ansi', 'result', 'before', 'after', 'base', 'trace', 'html', 'yml', 'yaml']);
// Leading bytes of binary document formats that can be NUL-free, whatever the file is named.
const BINARY_MAGIC = ['%PDF-', 'PK\x03\x04', '\x89PNG', 'GIF8', '\xff\xd8\xff', '%!PS', 'SQLite format 3', '!<arch>'];
function hasBinaryMagic(buf) {
  const head = buf.subarray(0, 16).toString('latin1');
  return BINARY_MAGIC.some((m) => head.startsWith(m)) || /^P[1-7][ \t\r\n]/.test(head);
}
function plainTextExtension(file) {
  const base = file.slice(file.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 && TEXT_EXT.has(base.slice(dot + 1).toLowerCase());
}

function writeAtomic(file, text, mode) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let lastCode = 'error';
  for (let attempt = 0; attempt < 8; attempt++) {
    const suffix = crypto.randomBytes(8).toString('hex');
    const tmp = path.join(dir, `.${base}.scrub-${process.pid}-${suffix}.tmp`);
    let fd = null;
    let opened = false;
    try {
      fd = fs.openSync(tmp, 'wx', mode & 0o777);
      opened = true;
      fs.writeFileSync(fd, Buffer.from(text, 'utf8'));
      fs.fchmodSync(fd, mode & 0o7777);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      lastCode = e.code || 'error';
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) { /* closed or never open */ }
      }
      if (opened) {
        try { fs.unlinkSync(tmp); } catch (_) { /* already gone */ }
      }
      if (lastCode !== 'EEXIST') break;
    }
  }
  const err = new Error('write failed');
  err.code = lastCode;
  throw err;
}

function classifyText(counts, file, text, rewriteCats, canRewrite, recordOk) {
  const hits = patterns.findAll(text);
  const seenLine = new Set();
  const seenCodeLine = new Set();
  for (const h of hits) {
    if (leakExempt(counts, file, h.category)) continue;
    const line = lineNo(text, h.index);
    if (canRewrite && rewriteCats.has(h.category) && !patterns.overlapsExcluded(text, h, rewriteCats)) {
      const k = `${h.category}\0${line}`;
      if (seenLine.has(k)) continue;
      seenLine.add(k);
      if (recordOk) addRewritable(counts, file, line, h.category);
      else if (!seenCodeLine.has(line)) {
        seenCodeLine.add(line);
        addManualCode(counts, file, line);
      }
    } else addManual(counts, h.category, file, line);
  }
}

function leakExempt(counts, file, category) {
  return counts.exempt.has(`${file}\0${category}`);
}

function readTracked(abs, file) {
  try {
    return fs.readFileSync(abs);
  } catch (e) {
    failIo(file, e.code, 'unreadable tracked file');
  }
}

function readTrackedLink(abs, file) {
  try {
    return fs.readlinkSync(abs);
  } catch (e) {
    failIo(file, e.code, 'unreadable symlink');
  }
}

function recordPathNameHits(counts, file) {
  if (!pathHasHit(file)) return;
  for (const h of patterns.findAll(file)) {
    if (!leakExempt(counts, file, h.category)) addManual(counts, h.category, file, 0);
  }
}

function scanFile(counts, root, file, pinnedSha) {
  const abs = path.join(root, file);
  recordPathNameHits(counts, file);
  if (!insideRoot(counts, abs)) return; // parent real path first: nothing outside the repo is touched, not even lstat
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch (e) {
    failIo(file, e.code, 'unreadable tracked file');
  }
  if (st.isSymbolicLink()) {
    const target = readTrackedLink(abs, file);
    if (pinnedSha) {
      const sha = crypto.createHash('sha256').update(Buffer.from(target)).digest('hex');
      if (sha === pinnedSha) return;
    }
    classifyText(counts, file, target, new Set(), false, false);
    return;
  }
  if (!st.isFile()) return;
  const buf = readTracked(abs, file);
  if (pinnedSha && crypto.createHash('sha256').update(buf).digest('hex') === pinnedSha) return;
  if (buf.includes(0) || hasBinaryMagic(buf)) {
    counts.binary++;
    return;
  }
  const pathUnsafe = pathHasHit(file);
  const envFile = patterns.isEnvFileName(file);
  const decFatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const decKeep = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
  let validUtf8 = true;
  try {
    decFatal.decode(buf);
  } catch (_) {
    validUtf8 = false;
  }
  const text = decKeep.decode(buf);
  const canRewrite = validUtf8 && !pathUnsafe && !envFile;
  const recordOk = canRewrite && isHistoricalRecord(file, text, st.mode);
  const rewriteCats = new Set(REWRITABLE.filter((c) => !leakExempt(counts, file, c)));
  if (envFile && !leakExempt(counts, file, 'env_file')) addManual(counts, 'env_file', file, 0);
  classifyText(counts, file, text, rewriteCats, canRewrite, recordOk);
  if (recordOk && counts.files.has(file)) {
    counts.pending.push({ abs, file, text, mode: st.mode, rewriteCats });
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
    manual_code: { files: counts.manualCode.files.size, lines: counts.manualCode.lines.size },
    binary_skipped: counts.binary,
    manual: { by_category: manual, locations: counts.locations },
  };
}

function printText(report) {
  const lines = [];
  lines.push(`mode ${report.mode}`);
  lines.push(`rewritable_files ${report.rewritable.files}`);
  lines.push(`rewritable_lines ${report.rewritable.lines}`);
  lines.push(`manual_code_files ${report.manual_code.files}`);
  lines.push(`manual_code_lines ${report.manual_code.lines}`);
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
  if (!o.registry) { // the repo's own registry is read only when its directory really lies inside the repo
    const top = fs.realpathSync(root);
    let dir = null;
    try { dir = fs.realpathSync(path.dirname(registry)); } catch (_) { /* refused below */ }
    if (!dir || !(dir === top || dir.startsWith(top.endsWith(path.sep) ? top : top + path.sep))) fail(2, 'default registry directory is outside the repository');
  }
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
  counts.realRoot = fs.realpathSync(root);
  counts.gitDirs = [path.join(counts.realRoot, '.git')];
  try {
    for (const flag of ['--absolute-git-dir', '--git-common-dir']) {
      counts.gitDirs.push(fs.realpathSync(path.resolve(root, git(root, ['rev-parse', flag]).toString('utf8').trim())));
    }
  } catch (_) { /* the .git entry above still applies */ }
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
      if (text !== job.text && REPLACE_ON) {
        // re-check right before writing: the tree may have changed since the scan
        let still = false;
        try {
          still = insideRoot(counts, job.abs) && fs.lstatSync(job.abs).isFile();
        } catch (_) {
          still = false; // removed since the scan; never surface the raw error (it carries the path)
        }
        if (!still) continue;
        try {
          writeAtomic(job.abs, text, job.mode);
        } catch (e) {
          failIo(job.file, e.code, 'write failed');
        }
      }
    }
  }
  const report = project(counts, o.apply);
  if (o.json) process.stdout.write(JSON.stringify(report) + '\n');
  else printText(report);
  process.exit(0);
}

if (require.main === module) main();

module.exports = { REWRITABLE, bucketOf, writeAtomic };
