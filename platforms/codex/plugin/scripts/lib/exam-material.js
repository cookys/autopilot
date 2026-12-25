'use strict';
// exam-material.js — exam-material path gate (Fleet-Task 01MAMPAH2085MP3ZNQFBYG3AG0).
//
// The incident this closes: a task brief named, by absolute path, another repo's
// exam-library tests and scoring results and asked a CLOUD engine to read them.
// A model that has seen the answers then skews every later exam of its own. Only
// that one shape is blocked: the brief NAMES a registered exam-material path AND
// the engine is not local. Files the engine reads on its own after it starts, and
// material pasted directly into the brief body, are out of reach — only named
// paths are compared, and path names only (material files are never opened).
//
// The path list lives OUTSIDE this public repo: the JSON file named by
// $AUTOPILOT_EXAM_MATERIAL_PATHS, or $HOME/.config/autopilot/exam-material-paths.json
// when unset. The repo carries only scripts/lib/exam-material-paths.example.json
// (fake paths — this repo is public, never a real host name, account or library dir).
//
// List format:
//   { "paths": ["/abs/dir/exam-*/", "bench/exams/"], "allow": [] }
// An entry starting with '/' is an absolute path; any other entry is repo-relative
// and applies inside ANY repo. '*' matches within one directory-name segment only
// (never across '/'). A trailing '/' marks a directory. Matching is on directory
// boundaries: /a/exam never matches /a/exam2. An 'allow' entry wins over 'paths'
// for the same candidate — judged across BOTH spellings of the candidate (the
// path as named and, when it exists, its realpath): if either hits allow, the
// candidate passes before the material check runs.
// A segment never contains whitespace, quotes, parentheses, backticks or a colon
// (they cannot be named unambiguously in free text); any other character,
// Unicode included, is a segment character.
//
// findMaterial(text, repoDir, env, warn): extracts the path strings the text names
// (absolute, ~, $HOME and relative; inside backticks and quotes included — the
// delimiters are simply not segment characters), normalizes each candidate (and,
// when it exists on disk, its realpath — a link into the material IS the material)
// and compares against the list. Sentence punctuation glued to the end of a path
// (「Read /a/exam.」 — period, comma, Chinese period) is stripped and retried, so
// it never breaks the match; a name that really ends in the same character still
// matches, because the candidate is tried as-is first. Returns the referenced
// string of the first material hit, or '' when none.
//
// Failure posture: the list is a refinement, never the dispatch. List file MISSING
// -> no match, silent. List file PRESENT but broken -> no match, one stderr line
// (a broken list must not stop every cloud dispatch).
//
// Consumers: data-class-policy.js — check-lane (after the lane verdict passed) and
// the check-material subcommand dispatch-review.sh calls on its spec/pack files.
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const os = require('os');

// --- list location ----------------------------------------------------------

function listFile(env = process.env) {
  const e = env || process.env;
  const fromEnv = String(e.AUTOPILOT_EXAM_MATERIAL_PATHS || '').trim();
  if (fromEnv) return fromEnv;
  return path.join(String(e.HOME || os.homedir()), '.config', 'autopilot', 'exam-material-paths.json');
}

// One list entry, parsed. null = not an entry (skipped, not fatal).
//   abs  — started with '/' (absolute); otherwise repo-relative (any repo)
//   re   — one anchored RegExp per segment; '*' spans the segment interior only
// A segment carries no whitespace, quote, parenthesis, backtick or colon (the
// delimiters free text is tokenized on — see extractCandidates); every other
// character, Unicode included (「考材-1225/測驗庫」), is a segment character.
const SEGMENT_DELIM = /[\s'"()`:]/;
function parseEntry(entry) {
  const s = String(entry || '').trim();
  if (!s) return null;
  const abs = s.startsWith('/');
  const body = s.replace(/^\/+/, '').replace(/\/+$/, '');
  // One conservative segment: a glob is a directory name, not prose.
  if (!body) return null;
  const segs = body.split('/');
  if (segs.some((x) => !x || SEGMENT_DELIM.test(x))) return null;
  const re = segs.map((seg) => {
    let out = '';
    for (const ch of seg) {
      if (ch === '*') out += '[^/]*';
      else if (/[.*+?^${}()|[\]\\]/.test(ch)) out += '\\' + ch;
      else out += ch;
    }
    return new RegExp(`^${out}$`);
  });
  return { abs, re, raw: s };
}

function entriesOf(data, key) {
  return (Array.isArray(data[key]) ? data[key] : [])
    .filter((x) => typeof x === 'string' && x.trim())
    .map(parseEntry)
    .filter(Boolean);
}

// The parsed list, or null = "no usable list, allow everything". A MISSING file
// is silent; a PRESENT-but-broken file explains itself on stderr once and still
// allows. `warn` (default: one line on stderr) reports the broken case.
function loadList(env = process.env, warn = (m) => process.stderr.write(`${m}\n`)) {
  const file = listFile(env);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'EISDIR')) return null;
    warn(`exam-material: list ${file} unreadable (${(e && e.code) || 'error'}); allowing`);
    return null;
  }
  let data;
  try { data = JSON.parse(raw); } catch {
    warn('exam-material: list is not valid JSON; allowing');
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    warn('exam-material: list must be a JSON object with a "paths" array; allowing');
    return null;
  }
  // Shape errors warn and pass, like every other broken-list case: the list is a
  // refinement, never the dispatch.
  if (!Array.isArray(data.paths)) {
    warn('exam-material: list "paths" must be a JSON array; allowing');
    return null;
  }
  if (data.allow !== undefined && !Array.isArray(data.allow)) {
    warn('exam-material: list "allow" must be a JSON array; allowing');
    return null;
  }
  return { paths: entriesOf(data, 'paths'), allow: entriesOf(data, 'allow'), file };
}

// --- candidate extraction ---------------------------------------------------

// Path strings named in free text. Delimiters (backticks, quotes, parentheses,
// markdown links) are simply not segment characters, so a path inside them is
// extracted whole. URLs are the one family skipped on purpose: a scheme '://'
// (or the ':' of an scp form) in front of a '/' disqualifies the match, and a
// segment character in front of a '/' means the token is relative, not absolute.
//
// A segment character is ANYTHING but the delimiters — whitespace, '/', ':'
// (URL scheme / scp form), quotes, parentheses, backticks and their full-width
// Chinese forms （）「」： — so Unicode text is a segment character too: a
// Chinese directory name (「考材-1225/測驗庫」) extracts whole, and prose glued
// directly after a path (「…x.js然後」) rides inside the last segment, where
// directory-prefix matching still reaches the registered parent. A token starts
// only after a delimiter (whitespace, quote, parenthesis, backtick) or at the
// string start — the lookbehind below — which keeps '~', '$', ':', '/' and '-'
// from double-starting the home, URL and relative forms.
const SEGCH = "[^\\s/:'\"()`:：（）「」]";
const TOKEN_START = `(?<![^\\s'"()\`：（）「」])`;
const ABS_RE = new RegExp(`${TOKEN_START}\\/(?:${SEGCH}+\\/)*${SEGCH}+\\/?`, 'g');
const HOME_RE = new RegExp(`(?:~|\\$HOME)(?:\\/${SEGCH}+)+\\/?`, 'g');
const REL_RE = new RegExp(`${TOKEN_START}(?:${SEGCH}+\\/)+${SEGCH}*`, 'g');

function extractCandidates(text) {
  const out = [];
  const push = (m) => { const t = m[0]; if (!out.includes(t)) out.push(t); };
  for (const m of String(text).matchAll(ABS_RE)) push(m);
  for (const m of String(text).matchAll(HOME_RE)) push(m);
  for (const m of String(text).matchAll(REL_RE)) push(m);
  return out;
}

// Sentence punctuation glued to the end of a path (「Read /a/exam.」 — period,
// comma, Chinese period and friends) is stripped and the candidate retried, so
// it never breaks the match. Every prefix of the trailing punctuation run is
// tried, as-is first: a name that really ends in the same character (「exam-dot.」)
// still matches at its own depth.
const SENTENCE_TAIL_RE = /[.．。，、,;；:!！?？…]+$/;
function sentenceVariants(token) {
  const m = token.match(SENTENCE_TAIL_RE);
  if (!m) return [token];
  const stem = token.slice(0, token.length - m[0].length);
  const out = [token];
  for (let n = m[0].length - 1; n >= 0; n -= 1) out.push(stem + m[0].slice(0, n));
  return out;
}

// A referenced token -> normalized absolute path (a ~/$HOME token expands against
// env.HOME; a relative token resolves against repoDir, or cwd when repoDir is empty).
function normalizeCandidate(token, repoDir, env = process.env) {
  const e = env || process.env;
  let t = String(token).replace(/\/+$/, '');
  let rest = null;
  if (t === '~' || t === '$HOME') rest = '';
  else if (t.startsWith('~/')) rest = t.slice(2);
  else if (t.startsWith('$HOME/')) rest = t.slice(6);
  if (rest !== null) {
    const home = String(e.HOME || os.homedir());
    return rest === '' ? path.normalize(home) : path.normalize(path.join(home, rest));
  }
  if (t.startsWith('/')) return path.normalize(t);
  return path.resolve(repoDir ? path.resolve(String(repoDir)) : process.cwd(), t);
}

// --- matching ----------------------------------------------------------------

// Candidate segments (an absolute path, root segment dropped) vs one parsed entry.
// Absolute entries prefix-match from the root; repo-relative entries prefix-match
// at ANY segment boundary (the entry applies inside any repo). Segment-wise
// equality is what keeps /a/exam off /a/exam2.
function entryHits(entry, segs) {
  const n = entry.re.length;
  if (entry.abs) {
    if (segs.length < n) return false;
    for (let i = 0; i < n; i += 1) if (!entry.re[i].test(segs[i])) return false;
    return true;
  }
  for (let start = 0; start + n <= segs.length; start += 1) {
    let ok = true;
    for (let i = 0; i < n; i += 1) {
      if (!entry.re[i].test(segs[start + i])) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

function isMaterial(list, candidateAbs) {
  const segs = String(candidateAbs).split('/').filter(Boolean);
  if (!segs.length) return false;
  if (list.allow.some((e) => entryHits(e, segs))) return false; // allow wins
  return list.paths.some((e) => entryHits(e, segs));
}

// One parsed entry, judged against BOTH spellings of a candidate: the path as
// named and, when it resolved on disk, its realpath. Either spelling hitting the
// entry counts.
function entryHitsSpelled(entry, norm, real) {
  const normSegs = String(norm).split('/').filter(Boolean);
  if (normSegs.length && entryHits(entry, normSegs)) return true;
  if (real && real !== norm) {
    const realSegs = String(real).split('/').filter(Boolean);
    if (realSegs.length && entryHits(entry, realSegs)) return true;
  }
  return false;
}

// The first referenced string that names registered exam material, or ''.
function findMaterial(text, repoDir, env = process.env, warn = undefined) {
  if (typeof text !== 'string' || !text) return '';
  const list = loadList(env || process.env, warn);
  if (!list || !list.paths.length) return '';
  const e = env || process.env;
  for (const token of extractCandidates(text)) {
    // Both spellings are computed up front: the path as named and — when it
    // exists — its realpath (a link into the material IS the material). If
    // EITHER spelling hits an allow entry the candidate passes before the
    // material check runs; the allow may cover the link's target while the
    // registered material covers the link, or the other way around.
    const spellings = [];
    for (const cand of sentenceVariants(token)) {
      const norm = normalizeCandidate(cand, repoDir, e);
      if (!norm) continue;
      let real = '';
      try {
        if (fs.existsSync(norm)) real = fs.realpathSync(norm);
      } catch { /* unresolvable: judged by name only */ }
      spellings.push({ norm, real });
    }
    if (spellings.some(({ norm, real }) => list.allow.some((en) => entryHitsSpelled(en, norm, real)))) continue;
    if (spellings.some(({ norm, real }) => list.paths.some((en) => entryHitsSpelled(en, norm, real)))) return token;
  }
  return '';
}

module.exports = {
  findMaterial,
  loadList,
  listFile,
  parseEntry,
  entryHits,
  isMaterial,
  extractCandidates,
  normalizeCandidate,
};
