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
 * Identity mode (--identities FILE): a forward fix for values that already
 * reached a public branch. FILE is JSON kept OUTSIDE the repo:
 * {"home_users":[...],"emails":[...],"email_domains":[...]}. Only a hit that names
 * one of those identities is rewritten, in ANY tracked text file (code and tests
 * too), to a role placeholder: /home/<user> (a shell file gets $HOME), -home-<user>-
 * (shell: -home-$USER-), an e-mail becomes u<8 hex of sha256>@example.com.
 * Left alone and listed in the report (file, hit count, reason; never a value):
 * a file whose sha256 appears in another tracked file (pinned), a file whose path
 * has a 64-hex segment, a leak-guard sha256 tree exemption, a registry (path,
 * category) entry, --exclude PATH (repeatable, exact path or "dir/" prefix),
 * project/backlog and .hippo (their own writers own them), evals/skill-onoff/prereg/
 * and evals/skill-onoff/packs/ (frozen, pinned). --email-domain PATH=DOMAIN
 * gives one file a different fake domain (a test whose subject is a non-test-looking address). Idempotent: a second run
 * finds nothing. --report FILE writes the JSON report (counts and file names).
 *
 * Exit: 0 dry-run or apply finished | 2 usage, git failure, bad registry, or
 *       --apply with no host list or a bad identities file.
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
  const o = { apply: false, root: process.cwd(), registry: null, json: false, identities: null, exclude: [], report: null, emailDomain: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a === '--root') {
      o.root = argv[++i];
      if (!o.root) fail(2, '--root needs a directory');
    } else if (a === '--registry') {
      o.registry = argv[++i];
      if (!o.registry) fail(2, '--registry needs a file');
    } else if (a === '--identities') {
      o.identities = argv[++i];
      if (!o.identities) fail(2, '--identities needs a file');
    } else if (a === '--exclude') {
      const v = argv[++i];
      if (!v) fail(2, '--exclude needs a path');
      o.exclude.push(v);
    } else if (a === '--email-domain') {
      const v = argv[++i] || '';
      const eq = v.indexOf('=');
      if (eq < 1 || eq === v.length - 1) fail(2, '--email-domain needs PATH=DOMAIN');
      o.emailDomain.set(v.slice(0, eq), v.slice(eq + 1));
    } else if (a === '--report') {
      o.report = argv[++i];
      if (!o.report) fail(2, '--report needs a file');
    } else if (a === '--json') o.json = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write('usage: scrub-tracked.js [--apply] [--root DIR] [--registry FILE] [--json] [--identities FILE [--exclude PATH]... [--email-domain PATH=DOMAIN]... [--report FILE]]\n');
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

// ---- identity mode --------------------------------------------------------

const HEX64 = /(?<![0-9a-fA-F])[0-9a-f]{64}(?![0-9a-fA-F])/g;
const PROTECTED_PREFIXES = [
  ['project/backlog/', 'protected: own writer'],
  ['.hippo/', 'protected: own writer'],
  ['evals/skill-onoff/prereg/', 'frozen: sha256-pinned prereg'],
  ['evals/skill-onoff/packs/', 'frozen: sha256-pinned eval packs'],
];

function loadIdentities(file) {
  let j;
  try {
    j = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail(2, `identities file unusable (${e.code || 'parse'})`);
  }
  const arr = (k) => (Array.isArray(j && j[k]) && j[k].every((s) => typeof s === 'string' && s.trim() !== '') ? j[k] : null);
  const homeUsers = arr('home_users');
  const emails = arr('emails');
  const domains = arr('email_domains');
  if (!homeUsers || !emails || !domains) fail(2, 'identities file malformed: needs home_users, emails, email_domains as arrays of non-empty strings');
  if (homeUsers.length + emails.length + domains.length === 0) fail(2, 'identities file is empty');
  return {
    homeUsers: new Set(homeUsers),
    emails: new Set(emails.map((s) => s.toLowerCase())),
    domains: new Set(domains.map((s) => s.toLowerCase())),
    homeRe: homeUsers.length
      ? homeUsers.map((u) => u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
      : null,
  };
}

function isShellLike(file, text) {
  return shellExtension(file) || hasShebang(text);
}

function fakeEmail(addr, domain) {
  const h = crypto.createHash('sha256').update(addr.toLowerCase()).digest('hex').slice(0, 8);
  return `u${h}@${domain || 'example.com'}`;
}

function emailIsIdentity(ids, addr) {
  const low = addr.toLowerCase();
  return ids.emails.has(low) || ids.domains.has(low.slice(low.lastIndexOf('@') + 1));
}

// Returns the rewritten text and per-category line sets; the matched value is never kept.
function identityRewrite(text, ids, shell, mailDomain) {
  const edits = []; // {index,length,repl,category}
  if (ids.homeRe) {
    const reHome = new RegExp(`(?<![A-Za-z0-9_.-])\\/(?:home|Users)\\/(?:${ids.homeRe})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'g');
    const reFlat = new RegExp(`(?<![A-Za-z0-9_])-(?:home|Users)-(?:${ids.homeRe})-`, 'g');
    let m;
    while ((m = reHome.exec(text)) !== null) {
      const root = m[0].startsWith('/home') ? '/home' : '/Users';
      edits.push({ index: m.index, length: m[0].length, repl: shell ? '$HOME' : `${root}/<user>`, category: 'home_path' });
    }
    while ((m = reFlat.exec(text)) !== null) {
      const root = m[0].startsWith('-home') ? '-home-' : '-Users-';
      edits.push({ index: m.index, length: m[0].length, repl: shell ? `${root}$USER-` : `${root}<user>-`, category: 'home_path' });
    }
  }
  for (const h of patterns.findAll(text, ['email'])) {
    if (emailIsIdentity(ids, h.match)) edits.push({ index: h.index, length: h.length, repl: fakeEmail(h.match, mailDomain), category: 'email' });
  }
  edits.sort((a, b) => a.index - b.index || b.length - a.length);
  const kept = [];
  let end = -1;
  for (const e of edits) {
    if (e.index < end) continue;
    kept.push(e);
    end = e.index + e.length;
  }
  let out = '';
  let pos = 0;
  for (const e of kept) {
    out += text.slice(pos, e.index) + e.repl;
    pos = e.index + e.length;
  }
  out += text.slice(pos);
  return { text: out, edits: kept };
}

function excludedByPath(list, file) {
  return list.some((x) => (x.endsWith('/') ? file.startsWith(x) : file === x));
}

function runIdentityMode(o, root, exempt, treeExempt) {
  const ids = loadIdentities(o.identities);
  const realRoot = fs.realpathSync(root);
  const gitDirs = [path.join(realRoot, '.git')];
  try {
    for (const flag of ['--absolute-git-dir', '--git-common-dir']) {
      gitDirs.push(fs.realpathSync(path.resolve(root, git(root, ['rev-parse', flag]).toString('utf8').trim())));
    }
  } catch (_) { /* the .git entry above still applies */ }
  const ctx = { realRoot, gitDirs };
  const listed = git(root, ['ls-files', '-z', '-s']).toString('utf8').split('\0').filter(Boolean);
  const files = [];
  for (const rec of listed) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const mode = rec.slice(0, rec.indexOf(' '));
    const file = rec.slice(tab + 1);
    if (!file || file.split('/').includes('..') || mode === '120000') continue;
    files.push(file);
  }
  // pass 1: read every text file once; collect sha256 tokens (pinned-by map)
  const store = new Map();
  const shaRef = new Map(); // sha -> first file naming it
  for (const file of files) {
    const abs = path.join(root, file);
    if (!insideRoot(ctx, abs)) continue;
    let st;
    try { st = fs.lstatSync(abs); } catch (e) { failIo(file, e.code, 'unreadable tracked file'); }
    if (!st.isFile()) continue;
    const buf = readTracked(abs, file);
    if (buf.includes(0) || hasBinaryMagic(buf)) continue;
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); } catch (_) { continue; }
    store.set(file, { abs, buf, text, mode: st.mode });
    if (text.length < 8 * 1024 * 1024) {
      for (const m of text.matchAll(HEX64)) if (!shaRef.has(m[0])) shaRef.set(m[0], new Set());
      for (const m of text.matchAll(HEX64)) shaRef.get(m[0]).add(file);
    }
  }
  const rewritten = { files: new Set(), lines: new Set(), byCategory: { home_path: { files: new Set(), lines: new Set() }, email: { files: new Set(), lines: new Set() } }, byBucket: { evidence: { files: new Set(), lines: new Set() }, archive: { files: new Set(), lines: new Set() }, other: { files: new Set(), lines: new Set() } } };
  const excluded = [];
  const jobs = [];
  for (const [file, rec] of store) {
    const shell = isShellLike(file, rec.text);
    const { text: out, edits } = identityRewrite(rec.text, ids, shell, o.emailDomain.get(file));
    const live = edits.filter((e) => !exempt.has(`${file}\0${e.category}`));
    if (live.length === 0) continue;
    const lineSet = new Set(live.map((e) => lineNo(rec.text, e.index)));
    let reason = null;
    const prot = PROTECTED_PREFIXES.find(([p]) => file.startsWith(p));
    if (prot) reason = prot[1];
    else if (excludedByPath(o.exclude, file)) reason = 'explicit --exclude';
    else if (treeExempt.has(file)) reason = 'leak-guard sha256 tree exemption';
    else if (file.split('/').some((seg) => /^[0-9a-f]{64}$/.test(seg))) reason = 'path carries a sha256 segment';
    else {
      const own = crypto.createHash('sha256').update(rec.buf).digest('hex');
      const by = shaRef.get(own);
      if (by) {
        const others = [...by].filter((f) => f !== file);
        if (others.length) reason = `sha256 pinned by ${others.length} other tracked file(s)`;
      }
    }
    if (reason) {
      excluded.push({ file: safePath(file) ? file : '(path withheld)', hits: live.length, lines: lineSet.size, reason, pinned_by: reason.startsWith('sha256 pinned') ? [...shaRef.get(crypto.createHash('sha256').update(rec.buf).digest('hex'))].filter((f) => f !== file && safePath(f)).slice(0, 3) : undefined });
      continue;
    }
    const b = bucketOf(file);
    for (const e of live) {
      const k = `${file}\0${lineNo(rec.text, e.index)}`;
      rewritten.files.add(file);
      rewritten.lines.add(k);
      rewritten.byCategory[e.category].files.add(file);
      rewritten.byCategory[e.category].lines.add(k);
      rewritten.byBucket[b].files.add(file);
      rewritten.byBucket[b].lines.add(k);
    }
    // only apply identity edits that are not registry-exempt: rebuild with those removed
    const liveSet = new Set(live);
    let text2 = '';
    let pos = 0;
    for (const e of edits) {
      if (!liveSet.has(e)) continue;
      text2 += rec.text.slice(pos, e.index) + e.repl;
      pos = e.index + e.length;
    }
    text2 += rec.text.slice(pos);
    jobs.push({ abs: rec.abs, file, text: text2, mode: rec.mode });
  }
  if (o.apply) {
    for (const job of jobs) {
      let still = false;
      try { still = insideRoot(ctx, job.abs) && fs.lstatSync(job.abs).isFile(); } catch (_) { still = false; }
      if (!still) continue;
      if (!REPLACE_ON) continue;
      try { writeAtomic(job.abs, job.text, job.mode); } catch (e) { failIo(job.file, e.code, 'write failed'); }
    }
  }
  const sz = (x) => ({ files: x.files.size, lines: x.lines.size });
  const report = {
    mode: o.apply ? 'apply' : 'dry-run',
    identity_mode: true,
    rewritable: {
      ...sz(rewritten),
      by_category: { home_path: sz(rewritten.byCategory.home_path), email: sz(rewritten.byCategory.email) },
      by_bucket: { evidence: sz(rewritten.byBucket.evidence), archive: sz(rewritten.byBucket.archive), other: sz(rewritten.byBucket.other) },
    },
    excluded,
  };
  if (o.report) fs.writeFileSync(o.report, JSON.stringify(report, null, 2) + '\n');
  if (o.json) process.stdout.write(JSON.stringify(report) + '\n');
  else {
    const L = [`mode ${report.mode}`, 'identity_mode true', `rewritable_files ${report.rewritable.files}`, `rewritable_lines ${report.rewritable.lines}`];
    for (const c of ['home_path', 'email']) L.push(`category ${c} files ${report.rewritable.by_category[c].files} lines ${report.rewritable.by_category[c].lines}`);
    for (const b of ['evidence', 'archive', 'other']) L.push(`bucket ${b} files ${report.rewritable.by_bucket[b].files} lines ${report.rewritable.by_bucket[b].lines}`);
    const groups = new Map();
    for (const x of excluded) {
      const k = x.reason.replace(/\d+ other/, 'N other');
      const g = groups.get(k) || { files: 0, hits: 0 };
      g.files++;
      g.hits += x.hits;
      groups.set(k, g);
    }
    for (const [k, g] of groups) L.push(`excluded files ${g.files} hits ${g.hits} (${k})`);
    if (!o.report) L.push('(pass --report FILE for the per-file excluded list)');
    process.stdout.write(L.join('\n') + '\n');
  }
  process.exit(0);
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
  if (o.identities) runIdentityMode(o, root, exempt, treeExempt);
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
