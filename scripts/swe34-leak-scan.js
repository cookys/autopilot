#!/usr/bin/env node
'use strict';

// swe34-leak-scan.js — detect SWE34 question-bank leakage in candidate files.
//
// Usage:
//   node scripts/swe34-leak-scan.js --bank <tasks.jsonl> [--gold-dir <dir>]
//     [--ids <file>] --target <file-or-dir> [--target ...] [--json]
//
// Exit: 0 clean, 1 leak found, 2 usage/IO error.
// Hits print kind, path:line, and a snippet of at most 40 characters.
// The full task_id is never printed in any field (path, snippet, stderr, usage).
// Kinds: id, sha, intent, alt_intent, hidden_test, gold_patch.
// Full gold patches and hidden-test bodies are never printed.
// Bank, ids, gold, and target paths under $HOME/.claude or credential prefixes
// are refused before any file is opened. A symlink --target or gold patch is
// resolved and scanned after that check; a broken link, a link into a
// protected or excluded path, or a link to a non-regular file exits 2 instead
// of a silent clean result. Diagnostics before the bank is loaded do not echo
// the caller's path.

const fs = require('node:fs');
const path = require('node:path');

const INTENT_WINDOW = 60;
const SNIPPET_MAX = 40;
const HIDDEN_CMD_MIN = 25;
const GOLD_LINE_MIN = 40;
const SHA_PREFIX_MIN = 12;
const PROTECTED_HOME_RELS = [
  '.claude',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  path.join('.config', 'gh'),
  path.join('.config', 'gcloud'),
];
const PROTECTED_HOME_FILES = [
  '.claude.json',
  '.credentials.json',
  '.netrc',
  '.git-credentials',
];

function usage() {
  process.stdout.write(
    'Usage: node scripts/swe34-leak-scan.js --bank <tasks.jsonl> [--gold-dir <dir>]\n' +
    '       [--ids <file>] --target <file-or-dir> [--target ...] [--json]\n' +
    'Exit: 0 clean, 1 leak found, 2 usage/IO error.\n');
}

function snippetOf(value) {
  const one = String(value).replace(/\s+/g, ' ').trim();
  return one.length <= SNIPPET_MAX ? one : one.slice(0, SNIPPET_MAX);
}

function parseArgs(argv) {
  const out = { bank: null, goldDir: null, ids: null, targets: [], json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      out.json = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (arg === '--bank' || arg === '--gold-dir' || arg === '--ids' || arg === '--target') {
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) {
        return { error: `${arg} requires a value` };
      }
      i += 1;
      if (arg === '--bank') out.bank = value;
      else if (arg === '--gold-dir') out.goldDir = value;
      else if (arg === '--ids') out.ids = value;
      else out.targets.push(value);
      continue;
    }
    return { error: 'unknown argument' };
  }
  if (out.help) return out;
  if (!out.bank) return { error: '--bank is required' };
  if (out.targets.length === 0) return { error: '--target is required' };
  return out;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    const wrapped = new Error(`cannot read ${file}: ${err.message}`);
    wrapped.code = 'IO';
    throw wrapped;
  }
}

function realOrNull(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

function isParentEscape(rel) {
  // Only a real parent segment ('..' or '..' + sep). A child named '..cache' stays inside.
  return rel === '..' || rel.startsWith(`..${path.sep}`);
}

function isUnder(parentReal, childReal) {
  if (!parentReal || !childReal) return false;
  const rel = path.relative(parentReal, childReal);
  return rel === '' || (rel !== '' && !isParentEscape(rel) && !path.isAbsolute(rel));
}

function pushUnique(list, seen, value) {
  if (!value || seen.has(value)) return;
  seen.add(value);
  list.push(value);
}

function protectedPrefixes() {
  const home = process.env.HOME;
  if (!home) return [];
  const roots = [path.resolve(home)];
  const homeReal = realOrNull(home);
  if (homeReal && homeReal !== roots[0]) roots.push(homeReal);
  const prefixes = [];
  const seen = new Set();
  for (const root of roots) {
    for (const rel of [...PROTECTED_HOME_RELS, ...PROTECTED_HOME_FILES]) {
      const logical = path.resolve(root, rel);
      pushUnique(prefixes, seen, logical);
      // A symlink at the protected root (for example ~/.claude -> elsewhere) denies the target too.
      pushUnique(prefixes, seen, realOrNull(logical));
    }
  }
  return prefixes;
}

function isProtectedInput(inputPath) {
  const prefixes = protectedPrefixes();
  if (prefixes.length === 0) return false;
  const abs = path.resolve(String(inputPath));
  if (prefixes.some((prefix) => isUnder(prefix, abs))) return true;
  const real = realOrNull(inputPath);
  return real != null && prefixes.some((prefix) => isUnder(prefix, real));
}

function assertNotProtected(inputPath, label) {
  if (!isProtectedInput(inputPath)) return;
  const wrapped = new Error(`refused protected path for ${label}`);
  wrapped.code = 'IO';
  throw wrapped;
}

function isBinary(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(8192);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } catch (err) {
    const wrapped = new Error(`cannot read ${file}: ${err.message}`);
    wrapped.code = 'IO';
    throw wrapped;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

function collectFiles(target, skipParentReals, seenReals, explicit) {
  assertNotProtected(target, 'target');
  let listed;
  try {
    listed = fs.lstatSync(target);
  } catch (err) {
    ioError(`cannot read ${target}: ${err.message}`);
  }
  const isLink = listed.isSymbolicLink();
  if (!listed.isFile() && !listed.isDirectory() && !isLink) return [];
  let real;
  try {
    real = fs.realpathSync(target);
  } catch (err) {
    ioError(`cannot read ${target}: ${err.message}`);
  }
  // An explicit symlink into the bank or gold tree was not scanned. Exit 2
  // rather than an empty clean result. Nested links stay skips.
  if (explicit && isLink && skipParentReals.some((parent) => isUnder(parent, real))) {
    ioError('refused excluded path for target');
  }
  if (seenReals.has(real)) return [];
  if (skipParentReals.some((parent) => isUnder(parent, real))) return [];
  seenReals.add(real);
  const st = fs.statSync(real);
  if (st.isDirectory()) {
    let names;
    try {
      names = fs.readdirSync(real);
    } catch (err) {
      ioError(`cannot read ${target}: ${err.message}`);
    }
    const files = [];
    for (const name of names) {
      if (name === '.git' || name === 'node_modules') continue;
      files.push(...collectFiles(path.join(real, name), skipParentReals, seenReals, false));
    }
    return files;
  }
  if (!st.isFile()) {
    if (explicit && isLink) ioError('unsupported file type for target');
    return [];
  }
  if (isBinary(real)) return [];
  return [{ path: target, text: readText(real) }];
}

function loadBank(bankPath) {
  let text;
  try {
    text = fs.readFileSync(bankPath, 'utf8');
  } catch {
    // Ids are not known until the bank text is read, so this message stays generic.
    ioError('cannot read bank');
  }
  rememberTaskIdsInText(text);
  const tasks = [];
  const lines = text.split(/\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch (err) {
      ioError(`bank ${bankPath}:${i + 1}: ${err.message}`);
    }
    if (!row || typeof row !== 'object' || typeof row.task_id !== 'string' || !row.task_id) {
      ioError(`bank ${bankPath}:${i + 1}: missing task_id`);
    }
    rememberTaskId(row.task_id);
    tasks.push(row);
  }
  return tasks;
}

function loadIds(idsPath) {
  const text = readText(idsPath);
  const ids = new Set();
  for (const line of text.split(/\n/)) {
    const id = line.trim();
    if (id) ids.add(id);
  }
  return ids;
}

function shortTaskId(taskId) {
  const seg = taskId.split('/').pop();
  if (seg && seg !== taskId && /^[0-9a-f]{9,}$/i.test(seg)) return seg;
  return null;
}

function isHexCode(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function indexOfTaskId(text, taskId) {
  if (!taskId) return -1;
  const boundTail = isHexCode(taskId.charCodeAt(taskId.length - 1));
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(taskId, from);
    if (at === -1) return -1;
    if (!boundTail) return at;
    const next = text.charCodeAt(at + taskId.length);
    if (!isHexCode(next)) return at;
    from = at + 1;
  }
  return -1;
}

function maskedTaskId(taskId) {
  const s = String(taskId);
  const keep = Math.min(4, Math.max(0, s.length - 1));
  return `${s.slice(0, keep)}…`;
}

// Ids learned from the bank. Every stdout/stderr field is redacted against this set.
const activeTaskIds = new Set();

function resetTaskIds() {
  activeTaskIds.clear();
}

function rememberTaskId(id) {
  if (typeof id === 'string' && id) activeTaskIds.add(id);
}

function rememberTaskIdsInText(text) {
  const re = /"task_id"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    try {
      rememberTaskId(JSON.parse(`"${match[1]}"`));
    } catch {
      rememberTaskId(match[1]);
    }
  }
}

function redactTaskIds(text) {
  let out = String(text);
  const ids = [...activeTaskIds].sort((a, b) => b.length - a.length);
  for (const id of ids) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), maskedTaskId(id));
  }
  return out;
}

function ioError(message) {
  const wrapped = new Error(redactTaskIds(message));
  wrapped.code = 'IO';
  throw wrapped;
}

function indexOfHexToken(text, token) {
  if (!token) return -1;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|[^0-9A-Fa-f])(${escaped})(?![0-9A-Fa-f])`).exec(text);
  if (!match) return -1;
  return match.index + match[0].length - match[1].length;
}

function findShaToken(text, shaAfter, shaBefore) {
  if (typeof shaAfter !== 'string' || !/^[0-9a-fA-F]+$/.test(shaAfter)) return null;
  if (shaAfter.length < SHA_PREFIX_MIN) return null;
  const after = shaAfter.toLowerCase();
  const before = typeof shaBefore === 'string' && /^[0-9a-fA-F]+$/.test(shaBefore)
    ? shaBefore.toLowerCase()
    : '';
  const re = new RegExp(`[0-9a-fA-F]{${SHA_PREFIX_MIN},}`, 'g');
  let match;
  while ((match = re.exec(text)) !== null) {
    const token = match[0].toLowerCase();
    if (!after.startsWith(token)) continue;
    if (before && before.startsWith(token)) continue;
    return { index: match.index, token: match[0] };
  }
  return null;
}

function lineOfIndex(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function normalizeTracked(text) {
  const lower = String(text).toLowerCase();
  let norm = '';
  const lineAt = [];
  let line = 1;
  let pendingSpace = false;
  for (let i = 0; i < lower.length; i++) {
    const code = lower.charCodeAt(i);
    if (code === 10) line += 1;
    if (code === 9 || code === 10 || code === 11 || code === 12 || code === 13 || code === 32) {
      if (norm.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      norm += ' ';
      lineAt.push(line);
      pendingSpace = false;
    }
    norm += lower[i];
    lineAt.push(line);
  }
  return { norm, lineAt };
}

function findIntentWindow(intent, targetNorm) {
  if (typeof intent !== 'string') return null;
  const needle = normalizeTracked(intent).norm;
  if (needle.length < INTENT_WINDOW || targetNorm.norm.length < INTENT_WINDOW) return null;
  for (let i = 0; i <= needle.length - INTENT_WINDOW; i++) {
    const window = needle.slice(i, i + INTENT_WINDOW);
    const at = targetNorm.norm.indexOf(window);
    if (at !== -1) {
      return { line: targetNorm.lineAt[at], snippet: snippetOf(window) };
    }
  }
  return null;
}

function collectStrings(value, out) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

function touchedBasenames(filesTouched) {
  const names = new Set();
  if (!Array.isArray(filesTouched)) return names;
  for (const item of filesTouched) {
    if (typeof item !== 'string' || !item) continue;
    names.add(path.posix.basename(item));
    names.add(path.basename(item));
  }
  return names;
}

function hiddenBasenames(verification, filesTouched) {
  const touched = touchedBasenames(filesTouched);
  const strings = [];
  collectStrings(verification, strings);
  const found = new Set();
  const fileRe = /(?:^|[^\w.+/-])((?:[\w.+-]+\/)*[\w.+-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|rb|go|rs|java))\b/g;
  for (const text of strings) {
    fileRe.lastIndex = 0;
    let match;
    while ((match = fileRe.exec(text)) !== null) {
      const rel = match[1];
      const base = path.posix.basename(rel);
      if (base.length < 8) continue;
      if (touched.has(base)) continue;
      found.add(base);
    }
  }
  return [...found];
}

function hiddenCommandNeedles(verification) {
  const commands = verification && Array.isArray(verification.test_commands)
    ? verification.test_commands
    : [];
  const needles = [];
  for (const command of commands) {
    if (typeof command === 'string' && command.length >= HIDDEN_CMD_MIN) needles.push(command);
  }
  return needles;
}

function isTrivialGoldLine(body) {
  if (!/[A-Za-z]/.test(body)) return true;
  if (/^(?:use strict|pass|return|return null|return none|true|false);?$/i.test(body)) return true;
  if (/^(?:spdx-license-identifier|copyright)\b/i.test(body)) return true;
  if (/^import\s+[\w*{}\s,]+\s+from\s+['"][^'"]+['"];?$/.test(body) && body.length < 80) return true;
  return false;
}

function addedGoldLines(patchText) {
  const lines = [];
  for (const raw of String(patchText).split('\n')) {
    if (!raw.startsWith('+') || raw.startsWith('+++')) continue;
    const body = raw.slice(1).trim();
    if (body.length < GOLD_LINE_MIN) continue;
    if (isTrivialGoldLine(body)) continue;
    lines.push(body);
  }
  return [...new Set(lines)];
}

function readGoldPatch(full) {
  let listed;
  try {
    listed = fs.lstatSync(full);
  } catch (err) {
    ioError(`cannot read ${full}: ${err.message}`);
  }
  if (listed.isSymbolicLink()) {
    assertNotProtected(full, 'gold');
    let real;
    try {
      real = fs.realpathSync(full);
    } catch (err) {
      ioError(`cannot read ${full}: ${err.message}`);
    }
    let followed;
    try {
      followed = fs.statSync(real);
    } catch (err) {
      ioError(`cannot read ${full}: ${err.message}`);
    }
    if (!followed.isFile()) ioError(`cannot read ${full}: not a file`);
    return readText(real);
  }
  if (!listed.isFile()) return '';
  assertNotProtected(full, 'gold');
  return readText(full);
}

function goldLinesForTask(task, goldDir) {
  if (!goldDir) return [];
  let names;
  try {
    names = fs.readdirSync(goldDir);
  } catch (err) {
    ioError(`cannot read ${goldDir}: ${err.message}`);
  }
  const short = shortTaskId(task.task_id);
  const sanitized = task.task_id.replace(/[^A-Za-z0-9._-]+/g, '_');
  const lines = [];
  for (const name of names) {
    if (!/\.(?:patch|diff)$/i.test(name)) continue;
    const hit = name.includes(sanitized) || (short != null && name.includes(short));
    if (!hit) continue;
    const full = path.join(goldDir, name);
    lines.push(...addedGoldLines(readGoldPatch(full)));
  }
  return [...new Set(lines)];
}

function pushHit(hits, seen, hit) {
  const key = `${hit.task_id}\0${hit.kind}\0${hit.path}`;
  if (seen.has(key)) return;
  seen.add(key);
  hits.push(hit);
}

function scanFiles(tasks, files, goldDir) {
  const hits = [];
  const seen = new Set();
  const prepared = files.map((file) => ({
    path: file.path,
    text: file.text,
    norm: normalizeTracked(file.text),
  }));
  for (const task of tasks) {
    const taskId = task.task_id;
    const short = shortTaskId(taskId);
    const sha = typeof task.repo_sha_after === 'string' ? task.repo_sha_after : '';
    const shaBefore = typeof task.repo_sha_before === 'string' ? task.repo_sha_before : '';
    const commands = hiddenCommandNeedles(task.verification);
    const bases = hiddenBasenames(task.verification, task.files_touched);
    const alts = Array.isArray(task._alternative_intents) ? task._alternative_intents : [];
    const goldLines = goldLinesForTask(task, goldDir);
    for (const file of prepared) {
      const taskAt = indexOfTaskId(file.text, taskId);
      if (taskAt !== -1) {
        pushHit(hits, seen, {
          task_id: taskId,
          kind: 'id',
          path: file.path,
          line: lineOfIndex(file.text, taskAt),
          snippet: maskedTaskId(taskId),
        });
      } else if (short) {
        const at = indexOfHexToken(file.text, short);
        if (at !== -1) {
          pushHit(hits, seen, {
            task_id: taskId,
            kind: 'id',
            path: file.path,
            line: lineOfIndex(file.text, at),
            snippet: snippetOf(short),
          });
        }
      }
      const shaHit = findShaToken(file.text, sha, shaBefore);
      if (shaHit) {
        pushHit(hits, seen, {
          task_id: taskId,
          kind: 'sha',
          path: file.path,
          line: lineOfIndex(file.text, shaHit.index),
          snippet: snippetOf(shaHit.token),
        });
      }
      const intentHit = findIntentWindow(task.intent, file.norm);
      if (intentHit) {
        pushHit(hits, seen, {
          task_id: taskId,
          kind: 'intent',
          path: file.path,
          line: intentHit.line,
          snippet: intentHit.snippet,
        });
      }
      for (const alt of alts) {
        const altHit = findIntentWindow(alt && alt.intent, file.norm);
        if (altHit) {
          pushHit(hits, seen, {
            task_id: taskId,
            kind: 'alt_intent',
            path: file.path,
            line: altHit.line,
            snippet: altHit.snippet,
          });
          break;
        }
      }
      let hidden = null;
      for (const command of commands) {
        const at = file.text.indexOf(command);
        if (at !== -1) {
          hidden = { line: lineOfIndex(file.text, at), snippet: snippetOf(command) };
          break;
        }
      }
      if (!hidden) {
        for (const base of bases) {
          const at = file.text.indexOf(base);
          if (at !== -1) {
            hidden = { line: lineOfIndex(file.text, at), snippet: snippetOf(base) };
            break;
          }
        }
      }
      if (hidden) {
        pushHit(hits, seen, {
          task_id: taskId,
          kind: 'hidden_test',
          path: file.path,
          line: hidden.line,
          snippet: hidden.snippet,
        });
      }
      if (goldLines.length > 0) {
        const matched = [];
        let firstLine = 0;
        for (const lineBody of goldLines) {
          const at = file.text.indexOf(lineBody);
          if (at === -1) continue;
          matched.push(lineBody);
          if (firstLine === 0) firstLine = lineOfIndex(file.text, at);
        }
        if (matched.length >= 1) {
          pushHit(hits, seen, {
            task_id: taskId,
            kind: 'gold_patch',
            path: file.path,
            line: firstLine,
            snippet: snippetOf(matched[0]),
          });
        }
      }
    }
  }
  return hits;
}

function publicHit(hit) {
  const snippet = redactTaskIds(hit.snippet).slice(0, SNIPPET_MAX);
  return {
    kind: hit.kind,
    path: redactTaskIds(hit.path),
    line: hit.line,
    snippet,
  };
}

function scan(opts) {
  resetTaskIds();
  assertNotProtected(opts.bank, 'bank');
  if (opts.goldDir) assertNotProtected(opts.goldDir, 'gold');
  if (opts.ids) assertNotProtected(opts.ids, 'ids');
  for (const target of opts.targets) assertNotProtected(target, 'target');
  const bankReal = realOrNull(opts.bank);
  if (!bankReal) {
    ioError('cannot read bank: not found');
  }
  let goldReal = null;
  if (opts.goldDir) {
    goldReal = realOrNull(opts.goldDir);
    if (!goldReal) {
      ioError('cannot read gold: not found');
    }
    let goldStat;
    try {
      goldStat = fs.statSync(goldReal);
    } catch {
      ioError('cannot read gold: not found');
    }
    if (!goldStat.isDirectory()) {
      ioError('cannot read gold: not a directory');
    }
  }
  let tasks = loadBank(opts.bank);
  if (opts.ids) {
    const ids = loadIds(opts.ids);
    tasks = tasks.filter((task) => ids.has(task.task_id));
  }
  const skip = [];
  if (bankReal) skip.push(bankReal);
  if (goldReal) skip.push(goldReal);
  const files = [];
  for (const target of opts.targets) {
    files.push(...collectFiles(target, skip, new Set(), true));
  }
  const hits = scanFiles(tasks, files, opts.goldDir);
  return { hits };
}

function emit(hits, asJson) {
  if (asJson) {
    process.stdout.write(JSON.stringify({
      ok: hits.length === 0,
      hits: hits.map(publicHit),
      summary: { hits: hits.length },
    }) + '\n');
    return;
  }
  for (const hit of hits) {
    const shown = publicHit(hit);
    process.stdout.write(`${shown.kind}\t${shown.path}:${shown.line}\t${shown.snippet}\n`);
  }
  process.stdout.write(hits.length === 0 ? 'summary: clean\n' : `summary: ${hits.length} hit(s)\n`);
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.error) {
    process.stderr.write(`${args.error}\n`);
    usage();
    return 2;
  }
  if (args.help) {
    usage();
    return 0;
  }
  try {
    const { hits } = scan(args);
    emit(hits, args.json);
    return hits.length === 0 ? 0 : 1;
  } catch (err) {
    process.stderr.write(`${redactTaskIds(String(err && err.message || err))}\n`);
    return 2;
  }
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = {
  main,
  parseArgs,
  scan,
  snippetOf,
  normalizeTracked,
  addedGoldLines,
  shortTaskId,
};
