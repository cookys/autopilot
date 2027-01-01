'use strict';
// scripts/lib/protected-paths.js — the do-not-touch list shared by
// fast-residue-clean.js and repo-residue-sweep.js (01MB8ZEW5W0N2PQ6699VC4N3CH).
//
// The list (protected-paths.json, schema protected-paths/1) has two kinds of
// entries:
//   name_patterns — regexes; a hit against a candidate path, main repo, or
//                   origin url is a plain denylist keep.
//   paths         — segment patterns; `*` inside a segment matches any run of
//                   characters that does not cross a `/`, every other
//                   character is literal. A pattern hits when its segments
//                   match a consecutive run of WHOLE path segments, so every
//                   level below a hit is a hit too: `tmp/ap-lane` keeps
//                   /x/tmp/ap-lane/a/b/c but not /x/tmp/ap-lane-old.
//
// Everything here fails closed: an unreadable file, bad JSON, a wrong schema,
// an empty or malformed array, or an uncompileable pattern is an error the
// caller must refuse to delete on. No function in this module throws.
// Node built-ins only.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_FILE = path.join(__dirname, 'protected-paths.json');
const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;

// One pattern segment to an anchored whole-segment RegExp. `*` spans any run
// of non-slash characters; every other character is literal.
function segmentRe(segment) {
  let out = '^';
  for (const ch of segment) out += ch === '*' ? '[^/]*' : ch.replace(ESCAPE_RE, '\\$&');
  return new RegExp(out + '$');
}

function isNonEmptyStringArray(v) {
  return Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string' && s.length > 0);
}

// Load and validate the list. Success:
//   { ok: true, names: [RegExp], entries: [{ text, segments: [RegExp] }] }
// Any problem: { ok: false, error: '<why>' }. Never throws.
function loadProtectedList(file = DEFAULT_FILE) {
  let txt;
  // Strict UTF-8: a replacement character would silently change a pattern.
  try { txt = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)); }
  catch (e) { return { ok: false, error: `cannot read ${file}: ${(e && (e.code || e.message)) || e}` }; }
  let doc;
  try { doc = JSON.parse(txt); }
  catch (e) { return { ok: false, error: `invalid JSON: ${e.message}` }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, error: 'top level must be an object' };
  if (doc.schema !== 'protected-paths/1') return { ok: false, error: `bad schema: ${JSON.stringify(doc.schema)}` };
  if (!isNonEmptyStringArray(doc.name_patterns)) return { ok: false, error: 'name_patterns must be a non-empty string array' };
  if (!isNonEmptyStringArray(doc.paths)) return { ok: false, error: 'paths must be a non-empty string array' };
  const names = [];
  for (const p of doc.name_patterns) {
    try { names.push(new RegExp(p, 'i')); }
    catch (e) { return { ok: false, error: `bad name pattern ${JSON.stringify(p)}: ${e.message}` }; }
  }
  const entries = [];
  for (const p of doc.paths) {
    const parts = p.split('/');
    for (const part of parts) {
      if (part.length === 0) return { ok: false, error: `bad path pattern ${JSON.stringify(p)}: empty segment` };
      try { segmentRe(part); }
      catch (e) { return { ok: false, error: `bad path pattern ${JSON.stringify(p)}: ${e.message}` }; }
    }
    entries.push({ text: p, segments: parts.map(segmentRe) });
  }
  return { ok: true, names, entries };
}

// Does entry.segments match a consecutive run of whole segments of `segs`?
function entryHits(entry, segs) {
  const n = entry.segments.length;
  for (let i = 0; i + n <= segs.length; i++) {
    for (let j = 0; j < n; j++) {
      if (!entry.segments[j].test(segs[i + j])) break;
      if (j === n - 1) return true;
    }
  }
  return false;
}

// The first protected entry p falls under, judging BOTH the resolved path and
// its realpath (a symlinked root that resolves into a protected directory is
// a hit; a protected-looking link name to somewhere else is a hit too).
//   entry hit    -> the entry's original text
//   name hit     -> 'name'
//   no hit       -> null
//   realpath fails with anything but ENOENT -> 'unresolvable'
function protectedHit(p, list) {
  const resolved = path.resolve(p);
  let real = null;
  try { real = fs.realpathSync(p); }
  catch (e) {
    if (!e || e.code !== 'ENOENT') return 'unresolvable';
    // ENOENT: the path is gone; judge the resolved string alone.
  }
  const strings = real !== null && real !== resolved ? [resolved, real] : [resolved];
  // Path entries first: containsProtected() ignores name hits, so a directory
  // that is both must answer with its entry.
  for (const s of strings) {
    const segs = s.split('/');
    for (const entry of list.entries) if (entryHits(entry, segs)) return entry.text;
  }
  if (strings.some((s) => list.names.some((re) => re.test(s)))) return 'name';
  return null;
}

// The first directory BELOW `dir` (dir itself is out of scope) that is
// protected. Real directories only: symlinks are never followed. node_modules
// is walked too: deleting `dir` deletes it. A readdir failure keeps the caller closed ('unreadable'); a
// directory that vanished mid-walk (ENOENT) is skipped. null when none.
function containsProtected(dir, list) {
  const stack = [dir];
  while (stack.length > 0) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch (e) {
      if (e && e.code === 'ENOENT') continue;
      return 'unreadable';
    }
    for (const ent of entries) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const p = path.join(d, ent.name);
      // Judged like every other child (protectedHit looks through the link's
      // name and its realpath); never descended into — a link is not walked.
      // A name pattern counts when the child's own name matches; a hit that
      // comes only from a parent's name is the denylist's business for `dir`.
      const hit = protectedHit(p, list);
      if (hit !== null && (hit !== 'name' || list.names.some((re) => re.test(ent.name)))) return p;
      if (ent.isSymbolicLink()) continue;
      stack.push(p);
    }
  }
  return null;
}

// Wrap a safe-delete module so the four deletion entry points refuse anything
// the list names (or contains). The list is loaded exactly once, when the
// wrapper is built. Unreadable list: every call refuses with
// protected_list_unreadable and the original function is never called.
// Otherwise a protected target refuses with protected_path; everything else
// passes through to the original with its arguments untouched.
function guardSafeDelete(safeDelete, { file } = {}) {
  const list = loadProtectedList(file);
  const refuse = () => ({ removed: false, reasons: ['protected_list_unreadable'] });
  if (!list.ok) {
    return {
      ...safeDelete,
      deleteWorktree: refuse,
      pruneMissingWorktree: refuse,
      removeDispatchClone: refuse,
      deleteBranch: refuse,
    };
  }
  const treeHit = (dir) => (dir !== null && dir !== undefined && dir !== '')
    && (protectedHit(dir, list) !== null || containsProtected(dir, list) !== null);
  const guarded = { ...safeDelete };
  const guardedTree = (arg) => {
    const a = arg || {};
    if (treeHit(a.path) || (a.repo && protectedHit(a.repo, list) !== null)) return { removed: false, reasons: ['protected_path'] };
    return null;
  };
  guarded.deleteWorktree = (arg) => {
    const blocked = guardedTree(arg);
    if (blocked) return blocked;
    return safeDelete.deleteWorktree(arg);
  };
  guarded.pruneMissingWorktree = (arg) => {
    const blocked = guardedTree(arg);
    if (blocked) return blocked;
    return safeDelete.pruneMissingWorktree(arg);
  };
  guarded.removeDispatchClone = (dir, opts) => {
    if (treeHit(dir)) return { removed: false, reasons: ['protected_path'] };
    return safeDelete.removeDispatchClone(dir, opts);
  };
  guarded.deleteBranch = (arg) => {
    const a = arg || {};
    if (a.repo && protectedHit(a.repo, list) !== null) return { removed: false, reasons: ['protected_path'] };
    return safeDelete.deleteBranch(arg);
  };
  return guarded;
}

module.exports = { loadProtectedList, protectedHit, containsProtected, guardSafeDelete };
