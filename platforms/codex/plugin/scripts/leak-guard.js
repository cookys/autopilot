#!/usr/bin/env node
'use strict';
/*
 * leak-guard.js — block personal data from entering tracked files.
 *
 *   node scripts/leak-guard.js [--staged | --range A..B | --tree <rev>] [--categories c1,c2] [--registry FILE] [--json]
 *
 * --staged and --range scan ONLY the lines a change ADDS (git diff -U0 --find-renames, filter ACMRT),
 * so history is never re-judged and a pure rename of an old file adds nothing.
 * --tree <rev> scans every tracked text file and symlink target (120000 blob, read without
 * dereferencing) at that revision (git ls-tree -r + git cat-file --batch, skipping binaries, any
 * evidence/ directory, and the sha256-pinned frozen eval-pack entries in TREE_EXEMPT_FILES) for the
 * categories named by --categories (comma-separated; default for --tree is every category).
 * Patterns: scripts/lib/personal-data-patterns.js (home/tmp/run paths, host names, private IPs,
 * credential shapes, e-mail addresses, and a file named .env or *.env).
 *
 * Exemptions: scripts/leak-guard-registry.json only (override with --registry). One entry per
 * file and category: {"path": "<full repo path>", "category": "<category>", "reason": "<why>"}.
 * A glob, a directory, or a missing reason is rejected. There is no directory exemption and no
 * warn mode. A registry (or host list) that is unreadable, unparsable or malformed fails (exit 2).
 *
 * On a block it prints every file:line and category, then one runnable redaction command
 * (scripts/redact-personal.js) covering all blocked files.
 *
 * Exit: 0 clean | 1 findings | 2 usage, git failure, or bad registry (never a pass).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const patterns = require('./lib/personal-data-patterns');

const DEFAULT_REGISTRY = 'scripts/leak-guard-registry.json';
const GLOB_CHARS = /[*?[\]{}]/;
const SHA256_RE = /^[0-9a-f]{64}$/;

// frozen eval packs, already public, pinned by manifest.json;
// evals/ is excluded from the 3.0 public export; PM ruling 01M7PFWX.
const TREE_EXEMPT_FILES = Object.freeze([
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-dc/scripts/resolve-review-loop.sh',
    sha256: 'b491ee63d90fa5ebac0d8b9eed9a5e58a574b575760a4050c28c56bb7bf40e10',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v2/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v3/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v4/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v5/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v6/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v7/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v8/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v9/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v10/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v11/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
  Object.freeze({
    path: 'evals/skill-onoff/packs/fixture-scripts-sg-red-v12/scripts/resolve-review-loop.sh',
    sha256: 'a9acf889121c4e14c88f8b96a998bd3ec2a752fb025943800081f8234227bd6f',
  }),
]);

function fail(code, msg) {
  process.stderr.write(`leak-guard: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const o = { mode: 'staged', range: '', tree: '', categories: null, registry: null, json: false };
  let explicitMode = null;
  const setMode = (m) => {
    if (explicitMode && explicitMode !== m) fail(2, '--staged, --range, and --tree are mutually exclusive');
    explicitMode = m;
    o.mode = m;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--staged') setMode('staged');
    else if (a === '--range') {
      setMode('range');
      o.range = argv[++i] || '';
      if (!o.range) fail(2, '--range needs A..B');
    } else if (a === '--tree') {
      setMode('tree');
      o.tree = argv[++i] || '';
      if (!o.tree || o.tree.startsWith('-')) fail(2, '--tree needs a revision');
    } else if (a === '--categories') {
      const raw = argv[++i] || '';
      if (!raw) fail(2, '--categories needs a comma-separated list');
      const cats = raw.split(',').map((s) => s.trim()).filter(Boolean);
      if (cats.length === 0) fail(2, '--categories needs at least one category');
      for (const c of cats) {
        if (!patterns.CATEGORIES.includes(c)) {
          fail(2, `unknown category ${c} (expected one of ${patterns.CATEGORIES.join(', ')})`);
        }
      }
      o.categories = new Set(cats);
    } else if (a === '--registry') {
      o.registry = argv[++i];
      if (!o.registry) fail(2, '--registry needs a file');
    } else if (a === '--json') o.json = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write('usage: leak-guard.js [--staged | --range A..B | --tree <rev>] [--categories c1,c2] [--registry FILE] [--json]\n');
      process.exit(0);
    } else fail(2, `unknown argument ${a}`);
  }
  if (!o.categories && o.mode === 'tree') o.categories = new Set(patterns.CATEGORIES);
  return o;
}

function loadRegistry(file, root) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    fail(2, `registry unreadable: ${file} (${e.code || e.message}). A missing registry is a failure, not a pass.`);
  }
  let j;
  try {
    j = JSON.parse(raw);
  } catch (e) {
    fail(2, `registry is not valid JSON: ${file} (${e.message})`);
  }
  if (!j || typeof j !== 'object' || Array.isArray(j) || j.version !== 1 || !Array.isArray(j.entries)) {
    fail(2, `registry malformed: ${file} needs {"version":1,"entries":[...]}`);
  }
  const exempt = new Set();
  j.entries.forEach((e, i) => {
    const at = `${file} entries[${i}]`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) fail(2, `${at}: not an object`);
    const keys = Object.keys(e).sort().join(',');
    if (keys !== 'category,path,reason') fail(2, `${at}: keys must be exactly path, category, reason`);
    if (typeof e.path !== 'string' || !e.path) fail(2, `${at}: path must be a non-empty string`);
    if (GLOB_CHARS.test(e.path)) fail(2, `${at}: glob characters are not allowed in path (${e.path})`);
    if (e.path.endsWith('/') || e.path.startsWith('/') || e.path.startsWith('./') || e.path.split('/').includes('..')) {
      fail(2, `${at}: path must be a full repo-relative file path, not a directory (${e.path})`);
    }
    let st = null;
    try {
      st = fs.statSync(path.join(root, e.path));
    } catch (err) { /* absent path: a stale entry, not a directory */ }
    if (st && st.isDirectory()) {
      fail(2, `${at}: path resolves to a directory under the repo root, not a file (${e.path})`);
    }
    if (!patterns.CATEGORIES.includes(e.category)) fail(2, `${at}: category must be one of ${patterns.CATEGORIES.join(', ')}`);
    if (typeof e.reason !== 'string' || e.reason.trim().length < 8) fail(2, `${at}: reason must say why (8+ chars)`);
    exempt.add(`${e.path}\0${e.category}`);
  });
  return exempt;
}

function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
  if (r.error) fail(2, `git failed: ${r.error.message}`);
  if (r.status !== 0) fail(2, `git ${args.join(' ')} exited ${r.status}: ${(r.stderr || '').trim()}`);
  return r.stdout;
}

function unquote(p) {
  if (!p.startsWith('"')) return p;
  try {
    return JSON.parse(p);
  } catch (_) {
    return p;
  }
}

function diffArgs(o, extra) {
  const a = ['diff', '--no-color', '--no-ext-diff', '--find-renames', '--diff-filter=ACMRT', ...extra];
  if (o.mode === 'staged') a.push('--cached');
  else a.push(o.range);
  return a;
}

/** File-name findings (env files). A pure rename of an already-.env name is history, not new. */
function envNameFindings(root, o) {
  if (o.categories && !o.categories.has('env_file')) return [];
  const toks = git(root, diffArgs(o, ['--name-status', '-z'])).split('\0');
  const out = [];
  for (let i = 0; i < toks.length && toks[i] !== ''; ) {
    const status = toks[i++];
    const first = toks[i++];
    const second = status[0] === 'R' || status[0] === 'C' ? toks[i++] : null;
    const file = second || first;
    const prior = second ? first : null;
    if (patterns.isEnvFileName(file) && !(prior && patterns.isEnvFileName(prior))) {
      out.push({ file, line: 0, category: 'env_file', snippet: path.basename(file) });
    }
  }
  return out;
}

/** Walk a -U0 diff and yield {file, line, content} for every added ('+') or removed ('-') line. */
function diffLines(text, sign) {
  const out = [];
  let minus = '';
  let plus = '';
  let line = 0;
  let inHunk = false;
  const clean = (p) => { const u = unquote(p); return u.startsWith('a/') || u.startsWith('b/') ? u.slice(2) : u; };
  for (const l of text.split('\n')) {
    if (l.startsWith('diff --git ')) { inHunk = false; minus = ''; plus = ''; continue; }
    if (!inHunk && l.startsWith('--- ')) { minus = clean(l.slice(4)); continue; }
    if (!inHunk && l.startsWith('+++ ')) { plus = clean(l.slice(4)); continue; }
    if (l.startsWith('@@ ')) {
      const m = l.match(sign === '+' ? /\+(\d+)/ : /-(\d+)/);
      line = m ? parseInt(m[1], 10) : 0;
      inHunk = true;
      continue;
    }
    // an added line belongs to the new path, a removed line to the old one (they differ on a rename)
    const file = sign === '-' ? (minus && minus !== '/dev/null' ? minus : plus) : (plus && plus !== '/dev/null' ? plus : minus);
    if (inHunk && l.startsWith(sign) && file && file !== '/dev/null') {
      out.push({ file, line, content: l.slice(1) });
      line++;
    }
  }
  return out;
}

/** Findings in the added lines of a diff, plus the text of each flagged line (file\0line -> text). */
function scanAdded(added, categories) {
  const out = [];
  const texts = new Map();
  if (categories && [...categories].every((c) => c === 'env_file')) return { findings: out, texts };
  for (const { file, line, content } of added) {
    for (const h of patterns.findAll(content, categories)) {
      const snippet = h.category === 'secret' ? `${h.match.slice(0, 4)}…` : h.match;
      out.push({ file, line, category: h.category, snippet });
      texts.set(`${file}\0${line}`, content);
    }
  }
  return { findings: out, texts };
}

/** The whole base..head diff is the floor: whatever it flags is blocked unless a revert allowance below covers it. */
function contentFindings(root, o) {
  return scanAdded(diffLines(git(root, diffArgs(o, ['-U0'])), '+'), o.categories);
}

function loadTreeExemptMap() {
  const overrideFile = process.env.LEAK_GUARD_TEST_TREE_EXEMPT || '';
  let list = TREE_EXEMPT_FILES;
  let source = 'TREE_EXEMPT_FILES';
  if (overrideFile) {
    source = overrideFile;
    let raw;
    try {
      raw = fs.readFileSync(overrideFile, 'utf8');
    } catch (e) {
      fail(2, `tree exempt list unreadable: ${overrideFile} (${e.code || e.message})`);
    }
    try {
      list = JSON.parse(raw);
    } catch (e) {
      fail(2, `tree exempt list is not valid JSON: ${overrideFile} (${e.message})`);
    }
    if (!Array.isArray(list)) {
      fail(2, `tree exempt list malformed: ${overrideFile} must be a JSON array`);
    }
  }
  const map = new Map();
  list.forEach((e, i) => {
    const at = `${source}[${i}]`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) fail(2, `${at}: not an object`);
    if (Object.keys(e).sort().join(',') !== 'path,sha256') fail(2, `${at}: keys must be exactly path, sha256`);
    if (typeof e.path !== 'string' || !e.path) fail(2, `${at}: path must be a non-empty string`);
    if (GLOB_CHARS.test(e.path) || e.path.endsWith('/') || e.path.startsWith('/') || e.path.startsWith('./') || e.path.split('/').includes('..')) {
      fail(2, `${at}: path must be a literal repo-relative file path (${e.path})`);
    }
    if (typeof e.sha256 !== 'string' || !SHA256_RE.test(e.sha256)) {
      fail(2, `${at}: sha256 must be 64 lowercase hex chars`);
    }
    if (map.has(e.path)) fail(2, `${at}: duplicate path (${e.path})`);
    map.set(e.path, e.sha256);
  });
  return map;
}

/**
 * Full-tree scan at <rev> (git ls-tree -r + git cat-file --batch; regular and 120000 symlink
 * blobs scanned without dereferencing; binaries skipped; sha256-pinned TREE_EXEMPT_FILES skipped
 * only while their blob sha256 at <rev> matches).
 * Reports hits for o.categories (default: every category).
 */
function treeFindings(root, o) {
  const treeExempt = loadTreeExemptMap();
  const rev = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${o.tree}^{tree}`], { cwd: root, encoding: 'utf8' });
  if (rev.error) fail(2, `git failed: ${rev.error.message}`);
  if (rev.status !== 0) fail(2, `unknown revision: ${o.tree}`);
  const treeOid = rev.stdout.trim();

  const ls = git(root, ['ls-tree', '-r', '-z', treeOid]);
  const wantEnv = o.categories.has('env_file');
  const wantContent = [...o.categories].some((c) => c !== 'env_file');
  const out = [];
  const entries = [];
  const uniqueOids = [];
  const seenOids = new Set();
  const needShaOids = new Set();

  for (const rec of ls.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    const type = meta[1];
    const oid = meta[2];
    const file = rec.slice(tab + 1);
    // Both regular files (100644/100755) and symlinks (120000, whose git blob holds the stored
    // link target text, read via git cat-file --batch without dereferencing) have type === 'blob'.
    if (type !== 'blob') continue;
    // Files under any evidence/ directory are excluded from the tree scan for now
    // (they will be removed by the release export).
    if (file.startsWith('evidence/') || file.includes('/evidence/')) continue;
    const isCandidate = wantContent || (wantEnv && patterns.isEnvFileName(file));
    if (!isCandidate) continue;
    const pinnedSha = treeExempt.get(file);
    entries.push({ oid, file, pinnedSha });
    if (pinnedSha) needShaOids.add(oid);
    if (wantContent || pinnedSha) {
      if (!seenOids.has(oid)) {
        seenOids.add(oid);
        uniqueOids.push(oid);
      }
    }
  }

  const blobHits = new Map();
  const blobSha256 = new Map();
  if (uniqueOids.length > 0) {
    const batch = spawnSync('git', ['-c', 'core.quotepath=false', 'cat-file', '--batch'], {
      cwd: root,
      input: `${uniqueOids.join('\n')}\n`,
      maxBuffer: 1024 * 1024 * 1024,
    });
    if (batch.error) fail(2, `git failed: ${batch.error.message}`);
    if (batch.status !== 0) {
      fail(2, `git cat-file --batch exited ${batch.status}: ${(batch.stderr ? batch.stderr.toString('utf8') : '').trim()}`);
    }

    const buf = batch.stdout;
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(10, pos);
      if (nl < 0) fail(2, 'git cat-file --batch: truncated header');
      const hdr = buf.subarray(pos, nl).toString('utf8');
      const sp1 = hdr.indexOf(' ');
      const sp2 = sp1 >= 0 ? hdr.indexOf(' ', sp1 + 1) : -1;
      if (sp1 < 0 || sp2 < 0) fail(2, `git cat-file --batch: unexpected header: ${hdr}`);
      const oid = hdr.slice(0, sp1);
      const size = parseInt(hdr.slice(sp2 + 1), 10);
      if (!Number.isFinite(size) || size < 0) fail(2, `git cat-file --batch: bad size in header: ${hdr}`);
      const bodyStart = nl + 1;
      const bodyEnd = bodyStart + size;
      if (bodyEnd > buf.length) fail(2, `git cat-file --batch: truncated object ${oid}`);
      const body = buf.subarray(bodyStart, bodyEnd);
      pos = bodyEnd + 1;
      if (needShaOids.has(oid)) {
        blobSha256.set(oid, crypto.createHash('sha256').update(body).digest('hex'));
      }
      if (!wantContent || body.includes(0)) {
        blobHits.set(oid, []);
        continue;
      }
      const hits = [];
      const lines = body.toString('utf8').split('\n');
      for (let idx = 0; idx < lines.length; idx++) {
        for (const h of patterns.findAll(lines[idx], o.categories)) {
          const snippet = h.category === 'secret' ? `${h.match.slice(0, 4)}…` : h.match;
          hits.push({ line: idx + 1, category: h.category, snippet });
        }
      }
      blobHits.set(oid, hits);
    }
  }

  for (const { oid, file, pinnedSha } of entries) {
    if (pinnedSha && blobSha256.get(oid) === pinnedSha) continue;
    if (wantEnv && patterns.isEnvFileName(file)) {
      out.push({ file, line: 0, category: 'env_file', snippet: path.basename(file) });
    }
    if (wantContent) {
      for (const h of blobHits.get(oid) || []) {
        out.push({ file, line: h.line, category: h.category, snippet: h.snippet });
      }
    }
  }
  return out;
}

const REVERT_TRAILER = 'Leak-Guard-Allow-Revert';

function resolveCommit(root, ref) {
  const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: root, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}

function rangeHead(root, range) {
  // split at the three-dot form first, then the two-dot form; the right side is the whole ref (it may contain dots)
  let i = range.indexOf('...');
  let n = 3;
  if (i < 0) { i = range.indexOf('..'); n = 2; }
  if (i < 0) return ''; // no right side we can name: fail closed (no allowance)
  const right = range.slice(i + n);
  return resolveCommit(root, right || 'HEAD'); // 'base..' means HEAD, as in git; unresolvable -> '' -> fail closed
}

/**
 * Valid revert commits of the range: sha -> reverted (anchor) sha. One git log reads every message; only a
 * message that contains the trailer key is parsed. Valid = not a merge, the trailer is in the final trailer
 * block (git's own parser), "This reverts commit <sha>." has its full stop, both shas resolve to the same
 * commit, and that anchor is an ancestor of the range head but not itself part of the range.
 */
function revertCandidates(root, o, head) {
  const cands = new Map();
  const log = git(root, ['log', '--no-color', '--topo-order', '--reverse', '--format=%H%x00%P%x00%B%x00', o.range]).split('\0');
  const isAncestor = new Map();
  const inRange = new Set();
  for (let i = 0; i + 2 < log.length; i += 3) inRange.add(log[i].trim());
  for (let i = 0; i + 2 < log.length; i += 3) {
    const sha = log[i].trim();
    const parents = log[i + 1].trim() ? log[i + 1].trim().split(/\s+/) : [];
    const body = log[i + 2];
    if (!sha || parents.length > 1 || !body.includes(`${REVERT_TRAILER}:`)) continue;
    const rv = body.match(/^This reverts commit ([0-9a-f]{7,64})\.\s*$/m);
    const parsed = spawnSync('git', ['interpret-trailers', '--parse'], { cwd: root, input: body, encoding: 'utf8' });
    const tr = parsed.status === 0 ? (parsed.stdout || '').match(new RegExp(`^${REVERT_TRAILER}:\\s*([0-9a-f]{7,64})\\s*$`, 'm')) : null;
    if (!rv || !tr) continue;
    const a = resolveCommit(root, rv[1]);
    if (!a || a !== resolveCommit(root, tr[1])) continue;
    // an anchor inside the range may have been the commit that first introduced the data: that is new, not legacy
    if (inRange.has(a)) continue;
    if (!isAncestor.has(a)) {
      isAncestor.set(a, spawnSync('git', ['merge-base', '--is-ancestor', a, head], { cwd: root }).status === 0);
    }
    if (isAncestor.get(a)) cands.set(sha, a);
  }
  return cands;
}

/**
 * Line number -> commit that introduced it, for the given lines of a file as it stands at head: ONE blame
 * call per file (several -L ranges, or the whole file when there are many lines). Missing lines map to ''.
 */
function blameFile(root, head, file, lines) {
  const args = ['blame', '-l', '--porcelain'];
  if (lines.length <= 500) for (const n of lines) args.push('-L', `${n},${n}`);
  args.push(head, '--', file);
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
  const map = new Map();
  if (r.status !== 0) return map;
  for (const l of (r.stdout || '').split('\n')) {
    const m = l.match(/^([0-9a-f]{64}|[0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/);
    if (m) map.set(parseInt(m[2], 10), m[1]);
  }
  return map;
}

/**
 * Range mode. Drops the findings of lines that a deliberate revert put back. Only content findings can be
 * covered (never env_file). A flagged line is covered when `git blame` at the range head says a valid
 * revert commit of this range introduced it AND the shared ledger still holds that line: the ledger key is
 * (anchor sha, file, text), counted by how often the anchor removed it (old path on a rename). Every revert
 * commit of one anchor spends from the same entry for the lines it added itself. A merge, an older commit or anything unproven stays blocked.
 * Blame and the log run only when the whole-range scan already has a content finding.
 */
function applyRevertAllowance(root, o, findings, texts) {
  if (o.mode !== 'range' || !findings.some((f) => f.category !== 'env_file')) return findings;
  const head = rangeHead(root, o.range);
  if (!head) return findings;
  const cands = revertCandidates(root, o, head);
  if (cands.size === 0) return findings;
  // Shared ledger: (anchor, file, text) -> times the anchor removed that line. Every valid revert commit,
  // oldest first, spends it for the lines it ITSELF added, whether or not they survive to the head, so a
  // second trailer for the same cleanup finds the entry used up. What a revert commit won is its grant.
  const ledger = new Map();
  const loaded = new Set();
  const grants = new Map(); // revert commit -> Map(file\0text -> lines it may still put back)
  for (const [sha, a] of cands) {
    if (!loaded.has(a)) {
      loaded.add(a);
      const text = git(root, ['show', '--no-color', '--no-ext-diff', '--find-renames', '--format=', '-U0', a]);
      for (const d of diffLines(text, '-')) {
        const k = `${a}\0${d.file}\0${d.content}`;
        ledger.set(k, (ledger.get(k) || 0) + 1);
      }
    }
    const own = new Map();
    const added = git(root, ['show', '--no-color', '--no-ext-diff', '--find-renames', '--diff-filter=ACMRT', '--format=', '-U0', sha]);
    for (const d of diffLines(added, '+')) {
      const k = `${a}\0${d.file}\0${d.content}`;
      if (!(ledger.get(k) > 0)) continue;
      ledger.set(k, ledger.get(k) - 1);
      own.set(`${d.file}\0${d.content}`, (own.get(`${d.file}\0${d.content}`) || 0) + 1);
    }
    grants.set(sha, own);
  }
  const covered = new Set();
  const tried = new Set();
  const wanted = new Map(); // file -> flagged line numbers
  for (const f of findings) {
    if (f.category === 'env_file' || !f.line) continue;
    if (!wanted.has(f.file)) wanted.set(f.file, new Set());
    wanted.get(f.file).add(f.line);
  }
  const blamed = new Map();
  for (const [file, set] of wanted) blamed.set(file, blameFile(root, head, file, [...set].sort((x, y) => x - y)));
  for (const f of findings) {
    const lk = `${f.file}\0${f.line}`;
    if (f.category === 'env_file' || !f.line || tried.has(lk)) continue;
    tried.add(lk);
    const who = (blamed.get(f.file) || new Map()).get(f.line) || '';
    const own = grants.get(who);
    if (!own) continue;
    const k = `${f.file}\0${texts.get(lk)}`;
    if (!(own.get(k) > 0)) continue;
    own.set(k, own.get(k) - 1);
    covered.add(lk);
  }
  // only content findings can be covered; env_file (and any non-content category) always stays
  return findings.filter((f) => f.category === 'env_file' || !covered.has(`${f.file}\0${f.line}`));
}

function shq(s) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) fail(2, 'not inside a git work tree');
  const root = top.stdout.trim();
  const exempt = loadRegistry(o.registry ? path.resolve(o.registry) : path.join(root, DEFAULT_REGISTRY), root);
  try {
    patterns.rules();
  } catch (e) {
    fail(2, e.message);
  }

  const seen = new Set();
  const findings = [];
  let kept;
  if (o.mode === 'tree') {
    kept = treeFindings(root, o);
  } else {
    const content = contentFindings(root, o);
    const candidates = [...envNameFindings(root, o), ...content.findings];
    kept = applyRevertAllowance(root, o, candidates, content.texts);
  }
  for (const f of kept) {
    if (exempt.has(`${f.file}\0${f.category}`)) continue;
    const key = `${f.file}\0${f.line}\0${f.category}\0${f.snippet}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push(f);
  }

  if (o.json) {
    process.stdout.write(JSON.stringify({ findings }, null, 2) + '\n');
    process.exit(findings.length ? 1 : 0);
  }
  if (findings.length === 0) process.exit(0);

  const files = [...new Set(findings.map((f) => f.file))];
  const out = [];
  out.push(`leak-guard: ${findings.length} personal-data finding(s) in ${files.length} file(s)`);
  for (const f of findings) out.push(`  ${f.file}${f.line ? `:${f.line}` : ''}  [${f.category}]  ${f.snippet}`);
  const fixable = [...new Set(findings.filter((f) => f.category !== 'env_file').map((f) => f.file))];
  if (fixable.length) {
    // absolute paths for the script and the files: the command runs as printed from any directory
    out.push('Redact (rewrites the whole file, then re-stage it):');
    out.push(`  node ${shq(path.join(__dirname, 'redact-personal.js'))} ${fixable.map((f) => shq(path.join(root, f))).join(' ')}`);
  }
  if (findings.some((f) => f.category === 'env_file')) out.push('An .env file cannot be redacted: unstage it (git rm --cached) and keep it out of the repo.');
  out.push(`A file that must keep a hit gets one entry (path, category, reason) in ${DEFAULT_REGISTRY}; directories and globs are refused.`);
  process.stderr.write(out.join('\n') + '\n');
  process.exit(1);
}

if (require.main === module) main();

module.exports = { TREE_EXEMPT_FILES, DEFAULT_REGISTRY, loadRegistry, loadTreeExemptMap };
