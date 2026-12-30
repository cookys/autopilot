#!/usr/bin/env node
'use strict';
/*
 * redact-tree.js — replace personal data across tracked working-tree files.
 *
 *   node scripts/redact-tree.js [--write] [--root DIR]
 *
 * Default is a dry-run: counts only (files, lines, each category). It never
 * prints a matched value. --write rewrites through redactFile (tmp + rename).
 * A second --write reports 0 changes.
 *
 * Paths come from `git ls-files -z` (tracked only), including evidence/ and
 * _archive/, which leak-guard --tree skips. History, the index and refs are
 * not touched. Binary files (a NUL byte) and symlinks are skipped. A file
 * whose name is .env or *.env is counted as env_file and not rewritten.
 * A TREE_EXEMPT_FILES pin whose working-tree sha256 still matches is not
 * rewritten; the report lists that repo-relative path and nothing else.
 * Never rewritten (BL-0597): anything under .hippo/ or project/backlog/,
 * and any path with a known-bad or corpus segment — those trees carry
 * records and fixtures whose bytes must survive verbatim. In code files
 * (.sh/.ts/.js/.mjs/.cjs/.mts/.cts) placeholders are shell-safe
 * __REDACTED_<kind>__ tokens, not <kind>, so an unquoted replacement
 * cannot become redirection or an angle-bracket expression.
 *
 * Exit: 0 scan finished | 2 usage, git failure, or unreadable file.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const patterns = require('./lib/personal-data-patterns');
const { redactFile } = require('./lib/personal-data-redact');
const { loadTreeExemptMap } = require('./leak-guard');

function fail(msg) {
  process.stderr.write(`redact-tree: ${msg}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { write: false, root: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write') o.write = true;
    else if (a === '--root') {
      o.root = argv[++i];
      if (!o.root) fail('--root needs a directory');
    } else if (a === '-h' || a === '--help') {
      process.stdout.write('usage: redact-tree.js [--write] [--root DIR]\n');
      process.exit(0);
    } else fail(`unknown option ${a}`);
  }
  return o;
}

function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) fail(`git failed (${r.error.code || 'error'})`);
  if (r.status !== 0) fail(`git exited (${r.status === null ? (r.signal || 'error') : r.status})`);
  return r.stdout;
}

function tally(text) {
  const hits = patterns.findAll(text);
  const lines = new Set();
  const by = {};
  for (const h of hits) {
    by[h.category] = (by[h.category] || 0) + 1;
    let line = 1;
    for (let i = 0; i < h.index; i++) if (text.charCodeAt(i) === 10) line++;
    lines.add(line);
  }
  return { lines: lines.size, by };
}

function isProtectedPath(rel) {
  if (rel.startsWith('.hippo/') || rel.startsWith('project/backlog/')) return true;
  const segs = rel.split('/');
  return segs.includes('known-bad') || segs.includes('corpus');
}

const CODE_EXTS = new Set(['.sh', '.ts', '.js', '.mjs', '.cjs', '.mts', '.cts']);

function writeCodeRedacted(abs, text) {
  const safe = text.replace(/<([a-z][a-z0-9-]*)>/g, '__REDACTED_$1__');
  const st = fs.statSync(abs);
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.redact-${process.pid}.tmp`);
  fs.writeFileSync(tmp, safe, { mode: st.mode & 0o7777 });
  fs.renameSync(tmp, abs);
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const root = o.root
    ? path.resolve(o.root)
    : git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  try {
    patterns.rules();
  } catch (e) {
    fail(e.message);
  }
  const exemptMap = loadTreeExemptMap();
  const listed = git(root, ['ls-files', '-z']).split('\0').filter(Boolean);
  const byCategory = {};
  for (const c of patterns.CATEGORIES) byCategory[c] = 0;
  let files = 0;
  let lines = 0;
  let written = 0;
  const exempt = [];

  for (const rel of listed) {
    if (rel.startsWith('/') || rel.split('/').includes('..')) fail(`refusing path ${rel}`);
    const abs = path.join(root, rel);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      fail(`${rel} (${e.code || 'error'})`);
    }
    if (!st.isFile()) continue;
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch (e) {
      fail(`${rel} (${e.code || 'error'})`);
    }
    if (buf.includes(0)) continue;
    if (isProtectedPath(rel)) continue;
    const pinned = exemptMap.get(rel);
    if (pinned !== undefined) {
      exempt.push(rel);
      continue;
    }
    if (patterns.isEnvFileName(rel)) {
      files += 1;
      byCategory.env_file += 1;
      continue;
    }
    const t = tally(buf.toString('utf8'));
    if (t.lines === 0) continue;
    files += 1;
    lines += t.lines;
    for (const [k, v] of Object.entries(t.by)) byCategory[k] += v;
    if (o.write) {
      if (CODE_EXTS.has(path.extname(rel).toLowerCase())) {
        const { text, hits } = patterns.redact(buf.toString('utf8'));
        if (hits.length > 0) {
          writeCodeRedacted(abs, text);
          written += 1;
        }
      } else {
        const r = redactFile(abs, 'write');
        if (r.changed) written += 1;
      }
    }
  }

  exempt.sort();
  const out = [];
  out.push(`mode: ${o.write ? 'write' : 'dry-run'}`);
  out.push(`files: ${files}`);
  out.push(`lines: ${lines}`);
  for (const c of patterns.CATEGORIES) out.push(`${c}: ${byCategory[c]}`);
  out.push('exempt:');
  for (const rel of exempt) out.push(rel);
  out.push(`written: ${written}`);
  process.stdout.write(out.join('\n') + '\n');
}

main();
