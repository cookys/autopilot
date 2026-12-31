#!/usr/bin/env node
/**
 * outbound-secret-scan.js — scan a payload BEFORE it is sent to an external engine
 * (dispatch-review.sh / dispatch-author.sh / dispatch-hetero.sh call it right before the runner spawn).
 *
 *   node outbound-secret-scan.js [--categories] [--allow FILE] [--host-facts[=strict]] FILE...
 *   node outbound-secret-scan.js --source-paths P...
 *   Source-path guard mode (--source-paths): check the PATHS only (never the file content)
 *   against the seat memory / conversation-record shape — a `.claude` or `.claude-*`
 *   directory segment with a `projects` directory segment after it that has something below
 *   it. Exit 0 none hit, 1 any hit (one stderr line naming the path), 2 the flag carries no
 *   path. No other scan runs in this mode; the FILE... usage above is unchanged.
 *   Exit 0 clean, 1 hit, 2 unreadable (missing file; also a bad --host-facts= value). With
 *   --host-facts also: 3 the host-name list env is unset (one warning line, the three
 *   built-in host-fact kinds still scanned; the calling rail warns and sends), 4 the env is
 *   set but the file is missing, unreadable or empty (the rail refuses). When several apply:
 *   2 outranks 1, 1 outranks 3 and 4.
 *   A NUL or non-UTF-8 file is binary: scanned as latin1 with a stderr note.
 *   Output: `<file>:<line>: <category>` per hit — NEVER the matched text. With
 *   --categories: one line, the sorted unique categories joined by commas.
 *
 * Categories: pem_key, bearer_token, token_prefix, url_credentials, long_base64, long_hex,
 *   number_run, b64_key32.
 * Token-prefix patterns (ghp_/sk-/xox...) are the shared hooks/_shared/secret-patterns.js
 * list; this file adds only the shapes that list does not cover (ported from alfred's
 * tools/outbound_scan.py rules).
 *
 * --host-facts[=strict] adds the host_fact category, opt-in because a dispatch payload
 * always carries worktree paths. Four kinds:
 *   1. private-range IPv4 (the four well-known private blocks; the octets live in
 *      isPrivateV4 below) — not loopback, not the three reserved documentation /24 blocks,
 *      not a masked network whose host bits are all zero (that notation is a rule, not a
 *      host), not a 5+-segment version.
 *   2. user@host ssh targets: an argument of ssh/scp/rsync/sftp, or user@host:path — not
 *      emails, not git@ public forges, not example.* / .test / .invalid, not package@version,
 *      not code decorators. The host may also be a dotted-quad address — public ones
 *      included; only the documentation example ranges are skipped — and the user name may
 *      start with a digit.
 *   3. hostnames ending .lan/.local/.internal — not ~/.local/ or $HOME/.local/ paths (no
 *      label before the dot), not an attribute call (`ident` preceded by a dot and followed
 *      by `(`). All three suffixes alike: in a CODE file (extension .js .cjs .mjs .jsx
 *      .ts .tsx .py .c .h .cc .cpp .cxx .hpp .rs .java .kt .swift .cs .go) a bare
 *      `ident.lan` / `ident.local` / `ident.internal` OUTSIDE strings and comments is
 *      property access (`doc.local === 1`, `cfg.lan`, `obj.internal = 1`),
 *      not a host — string/comment context comes from a small per-language lexical mask
 *      (every undetermined case keeps blocking). In the JS/TS family the division-vs-regex
 *      guess is gone: a line carrying any `/` that belongs to neither a `//` comment,
 *      `/*` nor a star-slash close (a division or a regex boundary, never guessed — the
 *      whole line is read as characters) keeps the exemption off for the whole
 *      line, and such a line that also carries a backtick or `/*` (a multi-line
 *      construct may swallow what follows) keeps it off for every later line of the
 *      file — or of a diff's file section (prefer over-blocking; no parser). Config/doc files (.json .yaml
 *      .toml .md ...), unknown kinds, and — in a git diff — a hunk whose `+++ b/path`
 *      header names no code file (or no header at all; the leading +, - or space of a
 *      content line is not code) keep blocking. The host-name list (kind 4) is untouched.
 *   4. whole-word names (case-insensitive) from $AUTOPILOT_OUTBOUND_HOST_NAMES: a file outside
 *      version control, one name per line, `#` comments. A word boundary is any character
 *      that is not an ASCII letter or digit, on either side of the name (no minimum length).
 *      A name whose match position sits inside the FIRST path segment after /home/ or /fast/
 *      — the account segment of a worktree path, as the whole segment or only part of it —
 *      is a stderr warning only, not a hit (the paths always travel); that segment may end
 *      at `/`, whitespace, a quote, end of line or punctuation. Under --host-facts=strict
 *      the same path mention is a host_fact hit too (for
 *      reviews that send only a diff and no real paths; the dispatch rails pass the plain
 *      flag). An empty value for the flag means plain --host-facts; any other value is a
 *      usage error (exit 2).
 *   The list is a backstop, never an attestation: names it does not list pass, and a clean
 *   scan never means the payload is free of host facts — the same stance as
 *   scripts/identifier-scan.js, which deliberately runs without any list.
 *
 * False-positive rule: a 43-char base64 key candidate must contain one of [0-9+/];
 * letters-only is an identifier (Kotlin test names, camelCase). Its boundary also
 * treats . _ - as token characters, so a path segment or identifier is not a key.
 *
 * Allowlist (known-public vectors): `.autopilot/outbound-scan-allow`, one line
 * `<sha256 of the exact matched token> <category> <reason>`; `#` comments allowed.
 * The sha is of the matched token only, so the rest of the file stays scanned.
 * Lookup: --allow FILE, else $AUTOPILOT_OUTBOUND_SCAN_ALLOW, else
 * <git toplevel or cwd>/.autopilot/outbound-scan-allow.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
// scripts/ copied without its sibling hooks/ (a test fixture or a standalone copy) has no shared token-prefix
// list: scan with the local shapes only and say so on stderr, instead of crashing into a bare "unreadable".
let secrets = { patterns: [] };
let prefixListMissing = false;
try { secrets = require('../../hooks/_shared/secret-patterns'); } catch { prefixListMissing = true; }

const LONG_RUN = 512;
const NUMBER_RUN = 64;

// A long run that is one repeated character or a short cycle (a filler line, a padding test) is not a key:
// flag it only when some 64-char window has key-like entropy (random hex ~3.8 bits/char, base64 ~5.7).
const WINDOW = 64;
const WINDOW_ENTROPY_MIN = 3.2;
function windowEntropy(w) {
  const counts = new Map();
  for (const ch of w) counts.set(ch, (counts.get(ch) || 0) + 1);
  let h = 0;
  for (const c of counts.values()) { const p = c / w.length; h -= p * Math.log2(p); }
  return h;
}
function looksRandom(run) {
  for (let i = 0; i + WINDOW <= run.length; i += WINDOW / 2) {
    if (windowEntropy(run.slice(i, i + WINDOW)) >= WINDOW_ENTROPY_MIN) return true;
  }
  return windowEntropy(run.slice(-WINDOW)) >= WINDOW_ENTROPY_MIN;
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function loadAllow(file) {
  const set = new Set();
  if (!file) return set;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return set; }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [sha, category] = line.split(/\s+/);
    if (/^[0-9a-f]{64}$/.test(sha || '') && category) set.add(`${sha} ${category}`);
  }
  return set;
}

function defaultAllowPath() {
  if (process.env.AUTOPILOT_OUTBOUND_SCAN_ALLOW) return process.env.AUTOPILOT_OUTBOUND_SCAN_ALLOW;
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  const root = top.status === 0 ? top.stdout.trim() : process.cwd();
  return path.join(root, '.autopilot', 'outbound-scan-allow');
}

const RE_PEM = /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|KEY BLOCK)-----/;
const PEM_TAIL = new Set(["'", '"', '`', '/', ')', ']', ',', '.', '，', '。', '、', '；', '：', '」', '』', '）']);
function pemAllowed(text, end) {
  const rest = text.slice(end);
  if (!(PEM_TAIL.has(rest[0]) || /^\s*$/.test(rest))) return false;
  const window = rest.split(/\r?\n|\\r\\n|\\[nr]|\r/).slice(0, 60);
  for (const line of window) {
    for (const m of line.matchAll(/[A-Za-z0-9+/=]{24,}/g)) {
      const s = m[0];
      if (/[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s)) return false;
    }
  }
  return true;
}
const RE_BEARER = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{20,}/i;
// user:password in a URL authority. Category only is emitted; the match itself stays internal.
const RE_URL_CRED = /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s/]+/i;
const RE_LONG = new RegExp(`[A-Za-z0-9+/]{${LONG_RUN},}={0,2}`);
// 43 base64 chars, optional '=' pad; neighbours may not continue the token.
const RE_KEY32 = /(?<![A-Za-z0-9+/=._-])([A-Za-z0-9+/]{43})(?:=)?(?![A-Za-z0-9+/=._-])/g;
const RE_NUM = /^-?\d+(?:\.\d+)?$/;

/** Every match on one line. A fresh global regex so lastIndex cannot hide a later token. */
function eachMatch(re, line) {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  return line.matchAll(new RegExp(re.source, flags));
}

// RFC 2606 / 6761 reserved example names: example.com/.net/.org and their subdomains, plus
// any host ending in .example, .invalid or .test. Case-insensitive, optional numeric port.
// Hostname labels allow only alphanumerics and hyphens, so a host field carrying '@', '%',
// a backslash or any other character (e.g. a percent-encoded name) never qualifies.
const RESERVED_EXACT = new Set(['example.com', 'example.net', 'example.org']);
function isReservedHost(hostField) {
  if (!hostField) return false;
  let name = hostField;
  const colon = hostField.indexOf(':');
  if (colon !== -1) {
    name = hostField.slice(0, colon);
    if (!/^\d+$/.test(hostField.slice(colon + 1))) return false;
  }
  const labels = name.toLowerCase().split('.');
  if (labels.some((l) => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l))) return false;
  const host = labels.join('.');
  if (RESERVED_EXACT.has(host)) return true;
  if (host.endsWith('.example.com') || host.endsWith('.example.net') || host.endsWith('.example.org')) return true;
  return host.endsWith('.example') || host.endsWith('.invalid') || host.endsWith('.test');
}

// --- host facts (--host-facts) ------------------------------------------------
// Opt-in category host_fact. Everything here runs ONLY when the caller passes the
// hostFacts object (scanText's third argument); without it the scan is byte-identical
// to the secret-only scan other programs depend on.
const RE_HOSTFACT_V4 = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![A-Za-z0-9])(?!\.\d)/g;
const RE_SSH_CMD = /(?:^|[^\w@])(?:ssh|scp|rsync|sftp)\s/g;
const RE_USER_HOST = /(?<![\w.@-])([A-Za-z][A-Za-z0-9._-]*)@([A-Za-z][A-Za-z0-9.-]*)(?::(\S+))?/g;
// The dotted-quad host shape RE_USER_HOST cannot match (its host must start with a letter).
// Public addresses count; only the documentation example ranges are skipped (isDocRangeV4).
// The user name may start with a digit.
const RE_USER_NUMHOST = /(?<![\w.@-])([A-Za-z0-9][A-Za-z0-9._-]*)@(\d{1,3}(?:\.\d{1,3}){3})(?![A-Za-z0-9])(?!\.\d)(?::(\S+))?/g;
const RE_HOST_SUFFIX = /(?<![\w-])([A-Za-z0-9][A-Za-z0-9-]*)\.(?:lan|local|internal)(?![A-Za-z0-9_-])(?!\.[A-Za-z0-9])(?!\()/gi;
const PUBLIC_FORGES = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);

function isPrivateV4(a, b, c, d) {
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return a === 100 && b >= 64 && b <= 127;
}

// The reserved documentation example ranges: real-looking dotted quads set aside for docs,
// never a host. Same three /24 blocks the private-range kind skips above.
function isDocRangeV4(host) {
  const [a, b, c] = host.split('.').map(Number);
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  return a === 203 && b === 0 && c === 113;
}

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// The suffix exemption (all three of .lan/.local/.internal alike) needs to know per line
// whether a match is BARE code (property
// access) or string/comment material. The scanner has no parser, so this is a
// conservative heuristic: the exemption applies only when (a) the file kind is a known
// code language by extension and (b) the match sits outside a string literal or comment
// per that language's simple lexical rules. In the JS/TS family a line carrying a bare
// `/` (not part of `//`, `/*` or a star-slash close — a division or a regex boundary,
// never guessed) keeps the exemption off for the whole line, and one that also carries
// a backtick or `/*` keeps it off for every later line of the file/section. Everything
// undetermined — config/doc files, unknown extensions, diff hunks without a determined
// code file — keeps blocking.
const HF_LANGS = {
  // The JS/TS family's regex literals are not recognized lexically: a line carrying a
  // bare `/` (a division or a regex boundary) keeps the suffix exemption off for the
  // whole line (hfLineSlashed in makeHfContext), so the mask never guesses.
  js: { quotes: ['"', "'", '`'], line: ['//'], block: true },
  py: { quotes: ['"', "'"], line: ['#'], block: false },
  c: { quotes: ['"'], line: ['//'], block: true },
  go: { quotes: ['"', '`'], line: ['//'], block: true },
};
const HF_CODE_EXTS = {
  '.js': 'js', '.cjs': 'js', '.mjs': 'js', '.jsx': 'js', '.ts': 'js', '.tsx': 'js',
  '.py': 'py',
  '.c': 'c', '.h': 'c', '.cc': 'c', '.cpp': 'c', '.cxx': 'c', '.hpp': 'c', '.rs': 'c',
  '.java': 'c', '.kt': 'c', '.swift': 'c', '.cs': 'c',
  '.go': 'go',
};
function hfLangForName(name) {
  if (!name) return null;
  return HF_CODE_EXTS[path.extname(name).toLowerCase()] || null;
}

/** True when `line` carries a `/` that belongs to neither a `//` line comment, `/*`
 * nor a star-slash close — i.e. a division or a regex-literal boundary. The JS/TS family
 * no longer
 * guesses which (the previous expression-start heuristic read `/` after `)` or `]` as
 * division and let the quote in /"/ open a phantom string that un-hid the hostname):
 * any such line keeps the suffix exemption off for the whole line. The check is on
 * the whole line's characters — no string awareness (prefer over-blocking). */
function hfLineSlashed(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '/') continue;
    const pre = line[i - 1], post = line[i + 1];
    if (pre === '/' || post === '/' || pre === '*' || post === '*') continue;
    return true;
  }
  return false;
}

/** Per-line lexical context for ONE line: `{mask}`. `mask[k]` is true at every
 * position of `content` inside a string literal or a comment, per the language family.
 * Regex literals are NOT recognized lexically: in the JS/TS family a line carrying a
 * bare `/` keeps the suffix exemption off for the whole line instead (makeHfContext's
 * hfLineSlashed rule — no division-vs-regex guess). `state` carries an open block
 * comment / multi-line string across lines; every uncertainty stays on the blocking
 * side (protected = the match still counts). */
function hfProtectedMask(content, lang, state) {
  const n = content.length;
  const mask = new Array(n).fill(false);
  const paint = (a, b) => { for (let k = a; k < b; k++) mask[k] = true; };
  // Where does the string opened by the quote sequence `q` at/before `from` close on this
  // line? Returns the index just past the closing quote, or -1 when it is still open.
  const closeString = (q, from) => {
    let j = from;
    while (j < n) {
      if (content[j] === '\\' && j + 1 < n) { j += 2; continue; }
      if (content.startsWith(q, j)) { j += q.length; return j; }
      j += 1;
    }
    return -1;
  };
  let i = 0;
  while (i < n) {
    if (state.block) {
      const end = content.indexOf('*/', i);
      if (end === -1) { paint(i, n); i = n; }
      else { paint(i, end + 2); state.block = false; i = end + 2; }
      continue;
    }
    if (state.q) {
      const j = closeString(state.q, i);
      if (j === -1) { paint(i, n); i = n; }
      else { paint(i, j); state.q = null; i = j; }
      continue;
    }
    let handled = false;
    for (const q of lang.quotes) {
      if (content[i] !== q) continue;
      let run = 1;
      while (run < 4 && content[i + run] === q) run++;
      const j = run >= 3 ? closeString(q.repeat(3), i + 3) : closeString(q, i + 1);
      if (run >= 3 && j === -1) { state.q = q.repeat(3); }
      if (run <= 2 && j === -1) { state.q = q; }
      if (j === -1) { paint(i, n); i = n; } else { paint(i, j); i = j; }
      handled = true;
      break;
    }
    if (handled) continue;
    let commented = false;
    for (const m of lang.line) {
      if (content.startsWith(m, i)) { paint(i, n); i = n; commented = true; break; }
    }
    if (commented) continue;
    if (lang.block && content.startsWith('/*', i)) {
      const end = content.indexOf('*/', i + 2);
      if (end === -1) { paint(i, n); state.block = true; i = n; }
      else { paint(i, end + 2); i = end + 2; }
      continue;
    }
    i += 1;
  }
  return { mask };
}

/** Per-line host-fact context for ONE input (the text being scanned): which language
 * family governs the suffix exemption on each line. Plain input: the file's own extension
 * decides once (sourceName). A git/unified diff: the `+++ b/path` header decides per file
 * section — the section is undetermined (blocking) until a `+++` follows a `---` — and the
 * leading +, - or space of a content line is stripped before the lexical mask. In the
 * JS/TS family a content line carrying a bare `/` (not part of `//`, `/*` or a
 * star-slash close) keeps
 * the suffix exemption off for the whole line (localOff), and one that also carries a
 * backtick or `/*` (a multi-line construct may swallow what follows) keeps it off for
 * every later line of the section (state.killed; prefer over-blocking, no parser). */
function makeHfContext(lines, sourceName) {
  const first = lines.find((l) => l.trim() !== '') || '';
  const isDiff = first.startsWith('diff --git ') || first.startsWith('--- ') || first.startsWith('+++ ');
  const plainLang = isDiff ? null : hfLangForName(sourceName);
  const state = { block: false, q: null, killed: false };
  let sectionLang = null;
  let pending = false;
  return {
    line(line) {
      let content = line;
      let codeLang = null;
      if (!isDiff) {
        codeLang = plainLang;
      } else if (line.startsWith('diff --git ')) {
        sectionLang = null; state.block = false; state.q = null; state.killed = false;
      } else if (line.startsWith('--- ')) {
        pending = true;   // old-file header: undetermined until the +++ names the new file
      } else if (line.startsWith('+++ ')) {
        pending = false;
        let p = line.slice(4).trim();
        if (p.startsWith('b/') || p.startsWith('a/')) p = p.slice(2);
        sectionLang = p === '/dev/null' ? null : hfLangForName(p);
        state.block = false; state.q = null; state.killed = false;
      } else if (!pending && sectionLang && line.length > 0 && /^[+ -]/.test(line)) {
        content = line.slice(1);
        codeLang = sectionLang;
      }
      // Headers, hunk markers, \ No newline..., unknown sections: never code content.
      if (codeLang) {
        const wasClosed = !(state.q || state.block);
        const r = hfProtectedMask(content, HF_LANGS[codeLang], state);
        let localOff = false;
        if (codeLang === 'js') {
          const slashed = hfLineSlashed(content);
          if (slashed) {
            localOff = true;
            if (content.includes('`') || content.includes('/*')) state.killed = true;
            // A slashed line that STARTED fresh: its quotes may sit inside a regex body
            // (a phantom string) or a division may have opened none at all — whatever
            // state the line opened is suspect and is discarded, so a later line's real
            // string is still masked. A line that started inside an open string/comment
            // keeps its carried state (that open construct is real).
            if (wasClosed) { state.q = null; state.block = false; }
          } else if (state.killed) {
            localOff = true;
          }
        }
        return { content, codeLang, mask: r.mask, localOff };
      }
      return { content, codeLang: null, mask: null, localOff: false };
    },
  };
}

/** Kinds 1-3 on one line: ordered, deduplicated candidate tokens.
 * ctx (from makeHfContext) carries the line's code context: all three suffixes
 * (.lan/.local/.internal) are exempt alike, and only when the line is bare code (outside
 * strings and comments) of a known code file — and, in the JS/TS family, the line is not
 * bare-`/`-slashed and no earlier slashed line carried a backtick or `/*` (ctx.localOff —
 * over-block, no division guess). The other kinds and the host-name list are unaffected. */
function hostFactCandidates(line, ctx) {
  const out = [];
  const push = (s) => { if (s && !out.includes(s)) out.push(s); };
  for (const m of line.matchAll(RE_HOSTFACT_V4)) {
    const o = m.slice(1).map(Number);
    if (o.some((x) => x > 255)) continue;
    const [a, b, c, d] = o;
    if (!isPrivateV4(a, b, c, d)) continue;
    // A masked network whose host bits are all zero is a rule, not a host.
    const pm = /^\/(\d{1,2})(?![\w.])/.exec(line.slice(m.index + m[0].length));
    if (pm && Number(pm[1]) <= 32) {
      const hostBits = 32 - Number(pm[1]);
      const mask = hostBits === 0 ? 0 : (0xffffffff >>> hostBits) >>> 0;
      const addr = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
      if ((addr & mask) === 0) continue;
    }
    push(m[0]);
  }
  const sshWindows = [];
  for (const cm of line.matchAll(RE_SSH_CMD)) {
    let win = line.slice(cm.index + cm[0].length);
    const cut = win.search(/[;|&#]/);
    if (cut !== -1) win = win.slice(0, cut);
    sshWindows.push(win);
  }
  for (const m of line.matchAll(RE_USER_HOST)) {
    const [, user, host, targetPath] = m;
    if (user.toLowerCase() === 'git' && PUBLIC_FORGES.has(host.toLowerCase())) continue;
    if (isReservedHost(host)) continue;
    if (targetPath || sshWindows.some((w) => w.includes(m[0]))) push(m[0]);
  }
  for (const m of line.matchAll(RE_USER_NUMHOST)) {
    const [, , host, targetPath] = m;
    if (isDocRangeV4(host)) continue;
    if (targetPath || sshWindows.some((w) => w.includes(m[0]))) push(m[0]);
  }
  for (const m of (ctx ? ctx.content : line).matchAll(RE_HOST_SUFFIX)) {
    // All three suffixes are context-exempt alike: a bare-code match in a known code file
    // is property access (`cfg.internal`, `obj.lan`, `doc.local`), not a host. Strings and
    // comments (mask true) and every non-code context keep blocking; in the JS/TS family a
    // line with a bare `/` — a division or a regex boundary, the mask cannot prove which —
    // or a line after such a line that carried a backtick or `/*` (ctx.localOff) keeps the
    // exemption off too: over-block, never guess.
    if (ctx && ctx.codeLang) {
      const suffix = m[0].slice(m[0].lastIndexOf('.') + 1);
      if (/^(?:lan|local|internal)$/i.test(suffix) && !ctx.localOff && !ctx.mask[m.index]) continue;
    }
    push(m[0]);
  }
  return out;
}

/** True when a match ending where `pre` ends sits inside the FIRST path segment that follows
 * /home/ or /fast/ (case-insensitive): every character between that prefix and the match is
 * still segment material — no `/` stepping into a later segment, no whitespace or quote
 * ending the path word. The segment itself may end at `/`, whitespace, a quote, end of line
 * or punctuation, and the name may be only part of the segment. */
function inAccountSegment(preRaw) {
  const pre = preRaw.toLowerCase();
  const at = Math.max(pre.lastIndexOf('/home/'), pre.lastIndexOf('/fast/'));
  return at !== -1 && !/[\s/'"`]/.test(pre.slice(at + 6));
}

/** Kind 4 on one line. Whole word (the neighbours are not ASCII letters or digits, no
 * minimum length), case-insensitive. A name whose match position sits inside the first path
 * segment after /home/ or /fast/ only flags pathMention (a hit too under strict). */
function hostNameListCandidates(line, names, strict) {
  const tokens = [];
  let pathMention = false;
  for (const name of names) {
    let wordRe;
    try { wordRe = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`, 'gi'); } catch { continue; }
    for (const m of line.matchAll(wordRe)) {
      if (inAccountSegment(line.slice(0, m.index))) {
        pathMention = true;
        if (strict) tokens.push(m[0]);
      } else tokens.push(m[0]);
    }
  }
  return { tokens, pathMention };
}

/** Scan decoded text. Returns [{line, category, token}] (token is for allowlisting only).
 * sourceName (the file being scanned) only feeds the host-fact suffix code-context; without
 * hostFacts the scan is identical with or without it. */
function scanText(text, allow = new Set(), hostFacts = null, sourceName = '') {
  const hits = [];
  const add = (line, category, token) => {
    if (allow.has(`${sha256(token)} ${category}`)) return;
    hits.push({ line, category, token });
  };
  const lines = text.split('\n');
  const hfCtx = hostFacts ? makeHfContext(lines, sourceName) : null;
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const n = i + 1;
    for (const m of eachMatch(RE_PEM, line)) {
      if (!pemAllowed(text, offset + m.index + m[0].length)) add(n, 'pem_key', m[0]);
    }
    for (const m of eachMatch(RE_BEARER, line)) add(n, 'bearer_token', m[0]);
    for (const m of eachMatch(RE_URL_CRED, line)) {
      const [, , pass, host] = /:\/\/([^\s/:@]+):([^\s/@]+)@([^\s/]+)$/i.exec(m[0]);
      // Only the url_credentials category is exempted for reserved example hosts; other rules
      // (token prefix, long runs, ...) still scan the password below and in later checks.
      // Reserved example hosts are exempt only when the match is not immediately
      // followed by `//` (a double-slash tail still counts as a credential URL).
      if (isReservedHost(host) && !line.startsWith('//', m.index + m[0].length)) continue;
      const placeholder = /^(?:%s|\{\}|\{[A-Za-z_][A-Za-z0-9_]*\}|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Z_][A-Z0-9_]*)$/.test(pass);
      if (placeholder && !host.includes('@') && !line.startsWith('//', m.index + m[0].length)) continue;
      add(n, 'url_credentials', m[0]);
    }
    for (const { pattern } of secrets.patterns) {
      for (const m of eachMatch(pattern, line)) add(n, 'token_prefix', m[0]);
    }
    for (const m of eachMatch(RE_LONG, line)) {
      if (!looksRandom(m[0])) continue;
      add(n, /^[0-9a-fA-F]+$/.test(m[0]) ? 'long_hex' : 'long_base64', m[0]);
    }
    if (line.length >= NUMBER_RUN * 2 - 1) {
      let run = 0;
      let start = 0;
      let off = 0;
      for (const part of line.split(',')) {
        const t = part.replace(/^[\s[\](){}]+|[\s[\](){}]+$/g, '');
        if (RE_NUM.test(t)) {
          if (run === 0) start = off;
          run++;
          if (run === NUMBER_RUN) { add(n, 'number_run', line.slice(start, off + part.length)); break; }
        } else run = 0;
        off += part.length + 1;
      }
    }
    RE_KEY32.lastIndex = 0;
    let m;
    while ((m = RE_KEY32.exec(line))) {
      // An SSH key fingerprint (ssh-keygen) is a public value: `SHA256:` + 43
      // base64 chars, no padding. Exempt only that exact shape, per match.
      if (m[1].length === 43 && !m[0].endsWith('=') && line.slice(m.index - 7, m.index) === 'SHA256:') continue;
      if (/[0-9+/]/.test(m[1])) add(n, 'b64_key32', m[0]);
    }
    if (hostFacts) {
      // One host_fact entry per line: the first candidate the allowlist does not exempt.
      const cands = [];
      if (hostFacts.names.length) {
        const r = hostNameListCandidates(line, hostFacts.names, hostFacts.strict);
        if (r.pathMention) hostFacts.pathMentions += 1;
        cands.push(...r.tokens);
      }
      cands.push(...hostFactCandidates(line, hfCtx.line(line)));
      for (const t of cands) {
        if (allow.has(`${sha256(t)} host_fact`)) continue;
        add(n, 'host_fact', t);
        break;
      }
    }
    offset += line.length + 1;
  }
  return hits;
}

/** Decode a buffer strictly: NUL or invalid UTF-8 returns null (the caller decides what binary means). */
function decodeStrict(buf) {
  if (buf.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return null; }
}

function loadHostNames(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const names = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    names.push(line);
  }
  return names;
}

// --- source-path guard (privateSourcePath) ----------------------------------
// Seat memory dirs and conversation records live under a `.claude` / `.claude-*` home
// segment with a `projects` directory below it (e.g. ~/.claude/projects/<project>/memory/,
// the pool shape .claude-pools/t/projects/...). A dispatch source file under one of those
// must never leave the seat. Path-only: no file content is read.
function privateSourcePathHits(absPath) {
  const segs = absPath.split('/');
  let claudeAt = -1;
  for (let i = 0; i < segs.length; i++) {
    if (segs[i] === '.claude' || segs[i].startsWith('.claude-')) { claudeAt = i; break; }
  }
  if (claudeAt === -1) return false;
  for (let j = claudeAt + 1; j < segs.length; j++) {
    if (segs[j] !== 'projects') continue;
    // Something must sit below `projects` (a file or directory segment): the bare
    // `.../projects` directory itself is not a source-file location.
    for (let k = j + 1; k < segs.length; k++) if (segs[k] !== '') return true;
    return false;
  }
  return false;
}

/** Is `p` a source path under a seat memory dir or conversation record? Compares
 * path.resolve(p) and fs.realpathSync(p) (the latter only when it resolves) — path
 * strings only, never reads the file. Returns the matched path string, else null. */
function privateSourcePath(p) {
  if (typeof p !== 'string' || p === '') return null;
  const candidates = [path.resolve(p)];
  try { candidates.push(fs.realpathSync(p)); } catch { /* unresolvable: the resolved string alone */ }
  for (const c of candidates) if (privateSourcePathHits(c)) return c;
  return null;
}

function main(argv) {
  let allowFile;
  let categoriesOnly = false;
  let hostFactsMode = '';   // '', 'on' (--host-facts / --host-facts=), 'strict'
  let sourcePathsMode = false;
  const sourcePaths = [];
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--allow') allowFile = argv[++i];
    else if (argv[i] === '--source-paths') {
      sourcePathsMode = true;
      // Every remaining argument is a path, also one that starts with '-'.
      sourcePaths.push(...argv.slice(i + 1));
      break;
    }
    else if (argv[i] === '--categories') categoriesOnly = true;
    else if (argv[i] === '--host-facts') hostFactsMode = 'on';
    else if (argv[i].startsWith('--host-facts=')) {
      const v = argv[i].slice('--host-facts='.length);
      // An empty value is plain --host-facts; anything but that or `strict` is a usage error.
      if (v !== '' && v !== 'strict') {
        process.stderr.write('outbound-secret-scan: usage: outbound-secret-scan.js [--categories] [--allow FILE] [--host-facts[=strict]] FILE...\n');
        return 2;
      }
      hostFactsMode = v === 'strict' ? 'strict' : 'on';
    }
    else if (argv[i] === '-h' || argv[i] === '--help') {
      process.stdout.write('Usage: outbound-secret-scan.js [--categories] [--allow FILE] [--host-facts[=strict]] FILE...\n');
      return 0;
    } else files.push(argv[i]);
  }
  if (sourcePathsMode) {
    // Source-path guard mode: paths only (privateSourcePath reads no content), no other scan.
    if (sourcePaths.length === 0) { process.stderr.write('outbound-secret-scan: --source-paths requires at least one path\n'); return 2; }
    for (const p of sourcePaths) {
      const hit = privateSourcePath(p);
      if (hit) {
        process.stderr.write(`outbound-secret-scan: 來源檔在席位記憶目錄或對話紀錄底下，不送外部引擎：${hit}\n`);
        return 1;
      }
    }
    return 0;
  }
  if (files.length === 0) { process.stderr.write('outbound-secret-scan: no files\n'); return 2; }
  if (prefixListMissing) process.stderr.write('outbound-secret-scan: hooks/_shared/secret-patterns.js not found next to scripts/, token-prefix list skipped\n');
  // --host-facts name list: a not-loaded list is NEVER silent (one warning line); the
  // built-in host-fact kinds still scan, and the exit code tells the rail which case
  // this was (3 unset → warn and send, 4 set but missing/unreadable/empty → refuse).
  let hostListStatus = 'ok';
  let hostBase = null;
  if (hostFactsMode) {
    const envVal = process.env.AUTOPILOT_OUTBOUND_HOST_NAMES;
    if (envVal === undefined || envVal === '') {
      hostListStatus = 'unset';
      process.stderr.write('outbound-secret-scan: 主機名單沒有載入，這次沒有查名字\n');
    } else {
      hostBase = loadHostNames(envVal);
      if (hostBase === null || hostBase.length === 0) {
        hostListStatus = 'bad';
        hostBase = null;
        process.stderr.write('outbound-secret-scan: 主機名單沒有載入，這次沒有查名字\n');
      }
    }
  }
  const allow = loadAllow(allowFile || defaultAllowPath());
  const out = [];
  const cats = new Set();
  let unreadable = false;
  for (const f of files) {
    let buf;
    try { buf = fs.readFileSync(f); } catch { out.push(`${f}: unreadable`); cats.add('unreadable'); unreadable = true; continue; }
    let text = decodeStrict(buf);
    if (text === null) {
      // An image or other binary attachment inside the prompt is not refused: every byte maps to one char
      // (latin1), so an ASCII token hidden in the binary is still found. One reason line on stderr.
      process.stderr.write(`outbound-secret-scan: ${f}: binary payload (NUL or not UTF-8), scanned as latin1, not refused\n`);
      text = buf.toString('latin1');
    }
    const hf = hostFactsMode
      ? { names: hostBase || [], strict: hostFactsMode === 'strict', pathMentions: 0 }
      : null;
    for (const h of scanText(text, allow, hf, f)) { out.push(`${f}:${h.line}: ${h.category}`); cats.add(h.category); }
    if (hf && !hf.strict && hf.pathMentions > 0) {
      // Never the name itself: output carries file, line and category only.
      process.stderr.write(`outbound-secret-scan: ${f}: 名單內主機名出現在工作樹路徑（僅警告，不算命中）\n`);
    }
  }
  if (categoriesOnly) { if (cats.size) process.stdout.write([...cats].sort().join(',') + '\n'); }
  else if (out.length) process.stdout.write(out.join('\n') + '\n');
  if (unreadable) return 2;
  if (cats.size) return 1;
  if (hostFactsMode && hostListStatus !== 'ok') return hostListStatus === 'unset' ? 3 : 4;
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { scanText, decodeStrict, loadAllow, sha256, privateSourcePath };
