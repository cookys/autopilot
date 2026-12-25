#!/usr/bin/env node
'use strict';
require('./_shared/hook-log.js').armStats('claude-home-read-guard', module);

// PreToolUse Claude default-config boundary. Card exceptions (never enabled by default):
// d-522f32f4 / d-7436a800: read this seat's own project's session files; writes only in its memory/.
// d-d031e0de: AUTOPILOT_CLAUDE_HOME_EXCEPTION=usage permits own-home projects/**/*.jsonl reads only.
// d-4b987a63: AUTOPILOT_CLAUDE_HOME_EXCEPTION=updater permits own-home plugins/** and settings.json.
// copy grant (card-bound, mode=copy, items+dest+expires_at): read-only tar -c / find / sha256sum over the listed own-home items, never credential-named files.
const fs = require('node:fs');
const path = require('node:path');
const deniedTrigger = new Map();

const READ_COMMANDS = new Set('cat head tail less more grep egrep rg ugrep ag find fd jq sed awk ls stat tree du tar zip xxd od strings diff python python3 node ruby perl sqlite3 base64 file wc sha256sum'.split(' '));
const WRITE_COMMANDS = new Set('cp mv rsync install ln tee truncate touch mkdir rm rmdir chmod chown'.split(' '));
const INTERPRETERS = new Set('python python3 node ruby perl'.split(' '));
const SHELLS = new Set(['bash', 'sh', 'zsh']);
const SCRIPT_SCAN_BYTES = 256 * 1024;
// Hangar bin seat tools (hooks/lib/seat-tool-allowlist.json). Executing one of these from
// */hangar/bin/<name> does not deny on what the script body might read. The command line itself is still judged.
let seatToolNames = null;
function seatToolAllowlist() {
  if (seatToolNames) return seatToolNames;
  seatToolNames = new Set();
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'lib', 'seat-tool-allowlist.json'), 'utf8');
    const json = JSON.parse(raw.replace(/^(?:\/\/[^\n]*\n)+/, ''));
    for (const name of json.tools || []) seatToolNames.add(String(name));
  } catch { /* missing list: no exemption */ }
  return seatToolNames;
}
function hangarBinSeatTool(resolved) {
  if (!resolved || isUnresolvedPath(resolved)) return false;
  const base = path.basename(resolved);
  if (!seatToolAllowlist().has(base)) return false;
  const binDir = path.dirname(resolved);
  return path.basename(binDir) === 'bin' && path.basename(path.dirname(binDir)) === 'hangar';
}
// Words in an interpreter body / stdin script that mean the named path is being written, not just read.
const WRITE_HINT = /(?:\bopen\s*\([^)]*,\s*['"][^'"]*[wax+]|\bwrite|appendFile|createWriteStream|\bunlink|\brename|\bcopyFile|\bshutil\.|\bos\.(?:remove|replace)|\bsed\s+(?:-\w*i|--in-place)|\btee\b|\bcp\b|\bmv\b|>|\binstall\b|\bln\b|\btruncate\b|\bdd\b|\brsync\b|\bperl\s+-\w*i|\.dump\b|\bsave\b)/;
// Words in an interpreter body that mean a named path is being opened or listed, not merely mentioned
// (readhole1b: a body executed as a program that open()/Path()/listdir()s a literal config-dir path).
const OPEN_BODY_HINT = /\b(?:open\s*\(|Path\s*\(|listdir|scandir|iterdir|read_text|readFile(?:Sync)?\s*\(|readdir(?:Sync)?\s*\(|File\.read)/;
// hooks-read grants (d-194fa034) cover only commands that cannot write: no sed/awk/perl/python/node -i, no find -delete/-exec, no fd -x, no xxd -r, no tree -o, rg/ugrep/ag --pre, file -C.
const HOOKS_READ_SAFE = new Set('cat head tail grep egrep jq ls stat du diff strings wc'.split(' '));   // only commands with no output-file, exec or compile flag (review: tree -o, rg --pre, file -C wrote)

function unquote(s) { return String(s).replace(/^(['"])(.*)\1$/, '$2'); }
function splitCommands(src) {
  return splitCommandsWithSeps(src).map((s) => s.text);
}
// Same cut as splitCommands, but each item also carries the operator that FOLLOWED it. splitCommands throws
// that away, and composition needs it: `find ... -print | xargs cat` arrives as two segments, and only the
// producer knows its stdout is consumed. `&`/`&&`/`||` count as composition (the next command may read this
// one's output); a bare `;` or newline does not — `cat a; ls b` leaves ls's stdout on the terminal.
function splitCommandsWithSeps(src) {
  const out = []; let cur = ''; let quote = ''; let escaped = false;
  // armStart: this item directly follows an unquoted `;;` (see casePatternItems).
  let armStart = false; let lastSemi = -2;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (escaped) { cur += c; escaped = false; continue; }
    if (c === '\\' && quote !== "'") { cur += c; escaped = true; continue; }
    if (quote) { cur += c; if (c === quote) quote = ''; continue; }
    // A shell comment (# at the start of a word, outside quotes) runs to the end of the line: its apostrophes and paths are not commands.
    if (c === '#' && (cur === '' || /\s$/.test(cur))) { while (i + 1 < src.length && src[i + 1] !== '\n') i++; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if ((c === '|' && cur.endsWith('>')) || (c === '&' && (cur.endsWith('>') || src[i + 1] === '>'))) { cur += c; continue; }
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      if (cur.trim()) { out.push({ text: cur.trim(), sep: c, armStart, end: i }); armStart = false; }
      else if (c === ';' && lastSemi === i - 1) armStart = !src.slice(src.lastIndexOf('\n', i) + 1, i).includes('#');
      if (c === ';') lastSemi = i;
      cur = '';
      if ((c === '|' || c === '&') && src[i + 1] === c) i++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push({ text: cur.trim(), sep: '', armStart, end: src.length });
  return out;
}
// 01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋四：case 的樣式 `docs/a.md|docs/b/*) …` 在 | 切開，docs/a.md 看起來像
// 要執行的程式。回傳確定是樣式的那幾段（索引）。只認得出位置的：緊接在 ;; 或 `case 詞 in` 之後，一路用 |
// 接到 `樣式)`，每個樣式都是沒有引號、替換與空白的一個詞。那一行前面有 #（可能是註解），或 heredoc 的收尾字
// 不是一般識別字（;; 可能是內文或收尾行）時看不準，不算。
const CASE_HEAD_RE = /^(?:(?:then|do|else)\s+)?case\s+(?:"[^"\n]*"|'[^'\n]*'|[^\s'"]+)\s+in$/;
const CASE_PATTERN_RE = /^[^\s'"`$()<>\\;&|{}#]+$/;
const ODD_HEREDOC_RE = /(?<!<)<<(?!<)(?!-?[ \t]*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1(?:[\s;|&)<>]|$))/;
function casePatternItems(src, parts) {
  const items = new Set();
  let odd = null;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].sep !== '|' || !CASE_PATTERN_RE.test(parts[i].text)) continue;
    const head = parts[i - 1];
    if (!parts[i].armStart && !(head && head.sep === '\n' && CASE_HEAD_RE.test(head.text)
      && !src.slice(src.lastIndexOf('\n', head.end - 1) + 1, head.end).includes('#'))) continue;
    let j = i;
    while (j < parts.length && parts[j].sep === '|' && CASE_PATTERN_RE.test(parts[j].text)) j++;
    const close = j < parts.length ? parts[j].text.indexOf(')') : -1;
    if (close <= 0 || !CASE_PATTERN_RE.test(parts[j].text.slice(0, close))) continue;
    if (odd === null) odd = ODD_HEREDOC_RE.test(src);
    if (odd) return new Set();
    for (; i < j; i++) items.add(i);
  }
  return items;
}
function words(src) {
  const out = []; let cur = ''; let q = ''; let escaped = false;
  for (const c of src) {
    if (escaped) { cur += c; escaped = false; continue; }
    if (c === '\\' && q !== "'") { escaped = true; continue; }
    if (q) { if (c === q) q = ''; else cur += c; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (/\s/.test(c)) { if (cur) out.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}
function rawWords(src) {
  const out = []; let cur = ''; let q = ''; let escaped = false;
  for (const c of src) {
    if (escaped) { cur += '\\' + c; escaped = false; continue; }
    if (c === '\\' && q !== "'") { escaped = true; continue; }
    if (q) { cur += c; if (c === q) q = ''; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (/\s/.test(c)) { if (cur) out.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}
function realOrLexicalRaw(p, cwd) {
  let raw = String(p || '');
  if (!path.isAbsolute(raw)) raw = `${cwd}${path.sep}${raw}`;
  // Resolve component-by-component so symlinks are expanded BEFORE any following `..`
  // and dangling symlinks still resolve their target's existing prefix + tail.
  let queue = raw.split('/').filter((s) => s !== '' && s !== '.');
  let resolved = '/';
  let hops = 0;
  let existing = true;
  while (queue.length) {
    const seg = queue.shift();
    if (seg === '..') {
      resolved = path.dirname(resolved);
      if (!existing) {
        try { if (!cachedLstat(resolved)) throw new Error('missing'); existing = true; } catch { existing = false; }
      }
      continue;
    }
    const next = resolved === '/' ? `/${seg}` : `${resolved}/${seg}`;
    if (existing) {
      let st = null;
      try { st = cachedLstat(next); } catch { st = null; }
      if (st && st.isSymbolicLink()) {
        // A loop or a chain longer than 40 hops does not resolve. Fail closed: return the
        // sentinel so every caller denies, instead of the still-unresolved link path.
        // The same symlink may appear twice on a path that is not a loop (`<L>/dir/../dir/f`);
        // the hop cap is what closes a real cycle.
        if (++hops > 40) return unresolvedPath(next);
        let target;
        try { target = fs.readlinkSync(next); } catch { existing = false; resolved = next; continue; }
        const targetSegs = target.split('/').filter((s) => s !== '' && s !== '.');
        if (path.isAbsolute(target)) {
          resolved = '/';
          existing = true;
        }
        queue = targetSegs.concat(queue);
        continue;
      }
      if (!st) existing = false;
    }
    resolved = next;
  }
  return path.normalize(resolved);
}
// An unresolvable symlink (hop limit or a loop) is not a path the guard may treat as "outside".
// Callers see this sentinel and deny. A normal resolved path never carries the mark.
const UNRESOLVED_MARK = '\0unresolved-symlink:';
// Lookups remembered for the current handle() only. handle() clears these at entry; nothing is written to disk.
const lstatByPath = new Map();
const statByPath = new Map();
const resolvedByPathKey = new Map();
let protectedHomesCache = null;
let protectedHomesCacheKey = '';
function cachedLstat(filePath) {
  if (lstatByPath.has(filePath)) return lstatByPath.get(filePath);
  let stat = null;
  try { stat = fs.lstatSync(filePath, { throwIfNoEntry: false }) || null; } catch { stat = null; }
  lstatByPath.set(filePath, stat);
  return stat;
}
function cachedStat(filePath) {
  if (statByPath.has(filePath)) return statByPath.get(filePath);
  let stat = null;
  try { stat = fs.statSync(filePath, { throwIfNoEntry: false }) || null; } catch { stat = null; }
  statByPath.set(filePath, stat);
  return stat;
}
function realOrLexical(p, cwd = process.cwd()) {
  const raw = String(p || '');
  const key = path.isAbsolute(raw) ? raw : `${cwd}\0${raw}`;
  if (resolvedByPathKey.has(key)) return resolvedByPathKey.get(key);
  const resolved = realOrLexicalRaw(p, cwd);
  resolvedByPathKey.set(key, resolved);
  return resolved;
}
function unresolvedPath(p) { return UNRESOLVED_MARK + String(p); }
function isUnresolvedPath(p) { return typeof p === 'string' && p.startsWith(UNRESOLVED_MARK); }
// A `}` with no matching `{` is the closer of ${VAR:-path} / ${VAR:+path}, not a brace glob.
// Drop those closers and substitute the default/alternate text so the path is the inner one.
// ${VAR:+alt} and ${VAR+alt} are statically two paths (empty when unset, alt when set). Both stay.
function stripUnmatchedClosers(cur) {
  let out = '';
  let depth = 0;
  for (const c of cur) {
    if (c === '{') { depth += 1; out += c; }
    else if (c === '}') { if (depth > 0) { depth -= 1; out += c; } }
    else out += c;
  }
  return out;
}
function peelShellParamVariants(s) {
  const raw = String(s);
  // ${name[@]} / ${name[*]} expands to list items, not a filesystem glob.
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\[(?:@|\*)\]\}$/.test(raw)) return [''];
  let variants = [raw];
  const plusRe = /\$\{(?:[A-Za-z_][A-Za-z0-9_]*|[#@*?!$]):?\+([^{}]*)\}/;
  const withOp = /\$\{(?:[A-Za-z_][A-Za-z0-9_]*|[#@*?!$])(?::?[-+=?])([^{}]*)\}/;
  const bare = /\$\{(?:[A-Za-z_][A-Za-z0-9_]*|[#@*?!$])\}/;
  for (let n = 0; n < 8 && variants.length <= 32; n++) {
    const next = [];
    let changed = false;
    for (const item of variants) {
      const pm = plusRe.exec(item);
      if (pm) {
        changed = true;
        const head = item.slice(0, pm.index);
        const tail = item.slice(pm.index + pm[0].length);
        next.push(head + pm[1] + tail, head + tail);
        continue;
      }
      if (withOp.test(item)) { changed = true; next.push(item.replace(withOp, '$1')); continue; }
      if (bare.test(item)) { changed = true; next.push(item.replace(bare, '')); continue; }
      next.push(item);
    }
    variants = next;
    if (!changed) break;
  }
  return [...new Set(variants.map(stripUnmatchedClosers))];
}
function peelShellParams(s) {
  const variants = peelShellParamVariants(s);
  return variants[0] || '';
}
// Forms bash can resolve only at runtime. Fail closed when the text touching the
// expansion (no whitespace between) names $HOME, ~, or a prefix/suffix of a protected
// directory name (leading dots stripped, length at least 2).
const OPAQUE_PARAM_RE = /\$\{(?:![A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*(?::\d+(?::\d+)?|,,?[^}]*|\^\^?[^}]*|##?[^}]*|%%?[^}]*|\/{1,2}[^}]*|@[A-Za-z]+))\}/g;
// An opaque expansion is judged by the path component it touches (pieceMayFormProtected). The earlier rule
// (PM 01M9DC1FG6, ruling A) tested fragment containment in the whole adjacent text and over-blocked
// resolve-dispatch.sh; containment is still used when that component holds another expansion.
function protectedDirFragments() {
  // The protected directory name without its leading dot. Derived from '.claude' so the spawn-site lint
  // (check-claude-spawn-sites S3/S9) does not read a bare program name; this guard never starts a process.
  const name = '.claude'.slice(1);
  const frags = new Set();
  for (let len = 2; len <= name.length; len++) {
    frags.add(name.slice(0, len));
    frags.add(name.slice(name.length - len));
  }
  return [...frags];
}
// A real ops command (hangar ap-pin-safe-ask.sh, 01M9GTNZGT) writes `$HOME/.local/state/hangar/ap-pin-safe-ask/${SHA:0:12}.tsv`.
// The expansion is a bounded substring `${NAME:off:len}` sitting d literal directories deep under a first directory
// that is not the protected one. Its value may hold `../`, so it is allowed only when len < 3*d + 7: too short to
// climb back to the home anchor and also spell the protected name. Every directory before it must be a plain
// literal (not `.` or `..`, no quotes hiding dots, no glob or expansion), and neither side may hold another
// expansion or home anchor. The protected-name checks on the touched pieces still run after this.
function underFixedNonProtectedDir(left, right, expr) {
  const sub = expr.match(/^\$\{[A-Za-z_][A-Za-z0-9_]*:\d+:(\d+)\}$/);
  if (!sub) return false;
  const len = Number(sub[1]);
  if (/[$`~]/.test(right)) return false;
  const m = left.replace(/["'\\]/g, '').match(/^(?:[A-Za-z_][A-Za-z0-9_]*=)?(?:\$HOME|\$\{HOME\}|~)\/(.*)$/s);
  if (!m || /[$`~]/.test(left.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=)?["']?(?:\$HOME|\$\{HOME\}|~)/, ''))) return false;
  const parts = m[1].split('/');
  const dirs = parts.slice(0, -1);
  if (dirs.length === 0 || dirs[0] === '.' + 'claude') return false;
  if (dirs.some((d) => d === '' || d === '.' || d === '..' || /[*?[\]{}]/.test(d))) return false;
  if (/[*?[\]{}]/.test(parts[parts.length - 1])) return false;
  return len < 3 * dirs.length + 7;
}
function opaqueAdjacentProtected(s) {
  const text = String(s || '');
  if (!text.includes('${')) return false;
  const frags = protectedDirFragments();
  OPAQUE_PARAM_RE.lastIndex = 0;
  let m;
  while ((m = OPAQUE_PARAM_RE.exec(text)) !== null) {
    const left = (text.slice(0, m.index).match(/[^\s]*$/) || [''])[0];
    const right = (text.slice(m.index + m[0].length).match(/^[^\s]*/) || [''])[0];
    const adj = left + '\n' + right;
    if ((adj.includes('$HOME') || adj.includes('${HOME}') || adj.includes('~')) && !underFixedNonProtectedDir(left, right, m[0])) return true;
    // The whole protected name on either side (e.g. `${HOME/x/y}/.claude/...`): the expansion may be a home path.
    if (cleanPiece(adj).includes('.' + 'claude')) return true;
    if (pieceMayFormProtected(lastPiece(left), frags, 'left') || pieceMayFormProtected(firstPiece(right), frags, 'right')) return true;
  }
  return false;
}
// The expansion can only complete the protected name inside the path component it touches. Pieces are cut at
// path and word punctuation after quotes and backslashes are dropped (01M9KJ3W86: `"${result%\}},\"source\":\"default\"}"`
// in resolve-dispatch.sh was denied because "default" contains "de").
const PIECE_SPLIT_RE = /[/=:,{}()<>|;&]/;
function cleanPiece(s) {
  // Collapse other expansions to a bare `$` first so brace splitting does not cut them apart.
  return String(s).replace(/["'\\]/g, '').replace(/\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g, '$');
}
function lastPiece(left) {
  const parts = cleanPiece(left).split(PIECE_SPLIT_RE);
  return parts[parts.length - 1];
}
function firstPiece(right) {
  return cleanPiece(right).split(PIECE_SPLIT_RE)[0];
}
function pieceMayFormProtected(piece, frags, side) {
  if (piece.length < 1) return false;
  // Another expansion in the same piece hides what precedes or follows it: keep the old containment test there.
  if (/[$`]/.test(piece)) return frags.some((f) => piece.includes(f));
  const full = '.' + 'claude';
  return side === 'left' ? full.startsWith(piece) : full.endsWith(piece);
}
function expandArgVariants(raw, homeOverride = null) {
  let p = String(raw || '');
  const home = homeOverride || process.env.HOME || require('node:os').homedir();
  p = p.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
  const out = [];
  for (const peeled of peelShellParamVariants(p)) {
    let q = peeled;
    if (q === '~' || q.startsWith('~/')) q = home + q.slice(1);
    else if (/^~[^/]+/.test(q)) {
      const user = q.slice(1).split('/')[0];
      if (user === 'root') q = '/root' + q.slice(user.length + 1);
      else q = `/home/${user}` + q.slice(user.length + 1);
    }
    if (q) out.push(q);
  }
  return out.length ? out : [p];
}
function expandHomeVars(raw, homeOverride = null) {
  let p = String(raw || '');
  const home = homeOverride || process.env.HOME || require('node:os').homedir();
  p = p.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
  p = peelShellParams(p);
  if (p === '~' || p.startsWith('~/')) p = home + p.slice(1);
  else if (/^~[^/]+/.test(p)) { const user = p.slice(1).split('/')[0]; if (user === 'root') p = '/root' + p.slice(user.length + 1); else p = `/home/${user}` + p.slice(user.length + 1); }
  return p;
}
function expand(raw, cwd = process.cwd(), homeOverride = null) {
  return realOrLexical(expandHomeVars(unquote(raw), homeOverride), cwd);
}
function protectedHomes() {
  const key = `${process.env.AUTOPILOT_CLAUDE_HOME_ROOTS}\0${process.env.HOME}`;
  if (protectedHomesCache && protectedHomesCacheKey === key) return protectedHomesCache.slice();
  protectedHomesCacheKey = key;
  protectedHomesCache = protectedHomesRaw();
  return protectedHomesCache.slice();
}
function protectedHomesRaw() {
  const roots = (process.env.AUTOPILOT_CLAUDE_HOME_ROOTS || '/home:/root').split(path.delimiter).filter(Boolean);
  const homes = new Set([path.resolve(process.env.HOME || require('node:os').homedir())]);
  for (const raw of roots) {
    const root = path.resolve(raw);
    if (root === '/root') homes.add('/root');
    else {
      homes.add(root);
      try { for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory()) homes.add(path.join(root, e.name)); } catch { /* names are still covered by lexical /home/<user> matching */ }
    }
  }
  return [...homes].map((h) => realOrLexical(h));
}
function protectedConfigDirs(homes) {
  const dirs = new Set();
  for (const h of homes) {
    const lex = path.join(h, '.claude');
    dirs.add(lex);
    dirs.add(realOrLexical(lex));
  }
  // a1-config-prefix: CLAUDE_CONFIG_DIR is a real config prefix only when it resolves
  // onto one of the HOME/.claude roots above. A non-default profile path stays outside
  // this set (existing allow). Workspace paths never enter this set.
  const cfgEnv = process.env.CLAUDE_CONFIG_DIR;
  if (cfgEnv) {
    const resolved = realOrLexical(cfgEnv);
    for (const cfg of [...dirs]) {
      if (resolved === cfg || resolved.startsWith(cfg + path.sep)) {
        dirs.add(resolved);
        dirs.add(path.resolve(cfgEnv));
        break;
      }
    }
  }
  return [...dirs];
}
// a1-config-prefix: a glob walk is home/config-anchored only for real config prefixes,
// this process HOME, and /home or /root. /fast, /tmp, repo and other workspace prefixes
// stay workspace even when a sandbox HOME happens to live under them.
function walkAnchoredOnHomeOrConfig(cur, homes, cfgDirs) {
  if (!cur || isUnresolvedPath(cur)) return true;
  if (configRoot(cur, homes, cfgDirs)) return true;
  if (cur === '/' || cur === '/home' || cur === '/root') return true;
  const home = realOrLexical(process.env.HOME || require('node:os').homedir());
  if (cur === home || homes.some((h) => cur === h || cur === realOrLexical(h))) return true;
  return false;
}
function configRoot(p, homes, cfgDirs = null) {
  if (isUnresolvedPath(p)) return p;
  if (cfgDirs) {
    for (const cfg of cfgDirs) if (p === cfg || p.startsWith(cfg + path.sep)) return cfg;
    return undefined;
  }
  for (const h of homes) {
    const lex = path.join(h, '.claude');
    if (p === lex || p.startsWith(lex + path.sep)) return h;
    const real = realOrLexical(lex);
    if (real !== lex && (p === real || p.startsWith(real + path.sep))) return h;
  }
  return undefined;
}
// Red-line accounts: only these accounts' config dir is fully protected. A fleet seat account reading its OWN
// config dir (non-credential, read-only) is allowed. List: claude-home-redline-accounts.json; env overrides.
function redlineAccounts() {
  const env = process.env.AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS;
  if (env !== undefined) return env.split(path.delimiter).filter(Boolean);
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'claude-home-redline-accounts.json'), 'utf8'));
    if (Array.isArray(j.accounts)) return j.accounts.map(String);
  } catch { /* unreadable list: fail closed below */ }
  return ['*'];
}
function ownSeatConfigRead(p, write, namesOnly = false) {
  if (write || isUnresolvedPath(p)) return false;
  const home = realOrLexical(process.env.HOME || require('node:os').homedir());
  const accounts = redlineAccounts();
  if (accounts.includes('*') || accounts.includes(path.basename(home))) return false;
  const cfg = realOrLexical(path.join(home, '.claude'));
  if (p !== cfg && !p.startsWith(cfg + path.sep)) return false;
  if (path.relative(cfg, p).split(path.sep).some((seg) => CRED_NAME.test(seg))) return false;
  // An existing directory (the config dir itself or a subdirectory) is never a plain readable file: recursive
  // readers, in-tree globs (credential-named descendants) and tar/grep -r all start from it. Only a non-recursive
  // `ls` (names only, namesOnly) may name it.
  let isDir = false;
  try { isDir = fs.statSync(p).isDirectory(); } catch { /* absent: treated as a file path */ }
  return isDir ? namesOnly : true;
}
// A find whose whole expression stays inside the plain name-filter grammar: only starting directories and
// a small set of name/type/depth/print flags are allowed. Patterns are filters, never path operands.
const PLAIN_FIND_DIR_RE = /^[A-Za-z0-9_.\-/]+$/;
const PLAIN_FIND_PATTERN_RE = /^[A-Za-z0-9_*?.\-]+$/;
function plainRawArgMatches(raw, tok) {
  if (typeof raw !== 'string') return false;
  // Any shell substitution/escape can hide the argument's real shape; fall back to the original rules.
  if (/[$`\\]|<\(|>\(/.test(raw)) return false;
  if (/["']/.test(raw)) {
    if (raw.length < 3) return false;
    const q = raw[0];
    if ((q !== '"' && q !== "'") || raw[raw.length - 1] !== q) return false;
    const inner = raw.slice(1, -1);
    if (/["']/.test(inner)) return false;
    return inner === tok;
  }
  // An unquoted glob word is expanded by the shell in the current directory before find runs;
  // it is not a plain name pattern, so fall back to the original rules.
  if (/[*?\[]/.test(raw)) return false;
  return raw === tok;
}
function rawHasUnquotedGlob(raw) {
  if (typeof raw !== 'string') return false;
  let q = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\' && q !== "'") { i++; continue; }
    if (q) { if (c === q) q = ''; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '*' || c === '?' || c === '[') return true;
  }
  return false;
}
function isPlainNameFind(args, rawArgs = null) {
  if (!Array.isArray(args)) return false;
  if (rawArgs !== null && rawArgs !== undefined) {
    if (!Array.isArray(rawArgs) || rawArgs.length !== args.length) return false;
    for (let i = 0; i < args.length; i++) if (!plainRawArgMatches(rawArgs[i], args[i])) return false;
  }
  let i = 0;
  while (i < args.length && !args[i].startsWith('-')) {
    if (!PLAIN_FIND_DIR_RE.test(args[i])) return false;
    i++;
  }
  // GNU find with no starting directory starts at the current directory; do not take the
  // patterns-only path when the starting-directory list would be empty.
  if (i === 0) return false;
  while (i < args.length) {
    const a = args[i];
    if (['-print', '-print0', '-not', '-o', '-a'].includes(a)) { i++; continue; }
    if (a === '-name' || a === '-iname') {
      const pat = args[i + 1];
      if (typeof pat !== 'string' || !PLAIN_FIND_PATTERN_RE.test(pat) || /^[.-]/.test(pat)) return false;
      i += 2; continue;
    }
    if (a === '-type') {
      const t = args[i + 1];
      if (typeof t !== 'string' || !/^[A-Za-z]$/.test(t)) return false;
      i += 2; continue;
    }
    if (a === '-maxdepth' || a === '-mindepth') {
      const n = args[i + 1];
      if (typeof n !== 'string' || !/^[0-9]+$/.test(n)) return false;
      i += 2; continue;
    }
    return false;
  }
  return true;
}
function plainNameFindDirs(args) {
  const dirs = [];
  for (const a of args) {
    if (a.startsWith('-') || !PLAIN_FIND_DIR_RE.test(a)) break;
    dirs.push(a);
  }
  return dirs;
}
// find over the unlisted seat's own home that only prints names (no -exec/-ok/-fprint*, which could read content).
function ownSeatHomeNamesOnly(p, ws) {
  if (ws.some((x) => /^-(?:exec|execdir|ok|okdir|fprint0?|fprintf|fls|delete)$/.test(x))) return false;
  const home = realOrLexical(process.env.HOME || require('node:os').homedir());
  if (p !== home) return false;
  const accounts = redlineAccounts();
  return !(accounts.includes('*') || accounts.includes(path.basename(home)));
}
function isOwnProject(p, ownRoot) { return p === ownRoot || p.startsWith(ownRoot + path.sep); }
// Current seat config dir: CLAUDE_CONFIG_DIR when set, otherwise HOME/.claude. Always realpath so a
// symlink into or out of the profile is judged where the files actually live.
function seatConfigDir() {
  const raw = process.env.CLAUDE_CONFIG_DIR
    || path.join(process.env.HOME || require('node:os').homedir(), '.claude');
  return realOrLexical(raw);
}
function exceptionAllows(p, ownRoot, isWrite, envMode) {
  const home = realOrLexical(process.env.HOME || require('node:os').homedir());
  if (isWrite) {
    // Write authorization keeps the original default-config boundary: only this seat's
    // HOME/.claude/projects/<hash>/memory may be written. The CLAUDE_CONFIG_DIR profile exception is
    // for reads only, so a non-default profile's projects/<ownHash>/memory stays denied. A non-memory
    // write falls through to the card-exception branches (updater) exactly as before.
    // Anchor at a fixed lexical path: resolve only the default config dir, then append
    // projects/<hash> without re-resolving — a symlink planted at projects/<hash> (or any
    // intermediate segment) must not redirect the write authorization. p arrives already
    // realpath-resolved, so a planted symlink can only move the target outside this fixed
    // prefix, which then fails the prefix check and is denied.
    const defaultCfg = realOrLexical(path.join(home, '.claude'));
    const defaultOwn = path.join(defaultCfg, 'projects', path.basename(ownRoot));
    const rel = path.relative(defaultOwn, p);
    if (rel === 'memory' || rel.startsWith(`memory${path.sep}`)) return true;
  } else {
    // Anchor the own-project allowlist at a FIXED lexical path beneath the seat's resolved config dir:
    // never re-resolve ownRoot, because a symlink planted at projects/<ownHash> would otherwise
    // redirect the allowlist to another project or profile. p arrives already realpath-resolved, so a
    // symlink at the anchor can only move the target outside this fixed prefix — which then fails the
    // prefix check and is denied.
    const ownLex = path.join(seatConfigDir(), 'projects', path.basename(ownRoot));
    if (isOwnProject(p, ownLex)) return true;
  }
  if (envMode === 'usage' && !isWrite) {
    const projects = realOrLexical(path.join(home, '.claude', 'projects'));
    return p.startsWith(projects + path.sep) && p.endsWith('.jsonl');
  }
  if (envMode === 'updater') {
    const plugins = realOrLexical(path.join(home, '.claude', 'plugins'));
    return p === realOrLexical(path.join(home, '.claude', 'settings.json')) || p.startsWith(plugins + path.sep);
  }
  return false;
}
// d-194fa034: read-only view of the own home's hook wiring (hooks/**, settings*.json, plugins/**/hooks/**); never a write.
function hooksReadScope(p) {
  const base = realOrLexical(path.join(process.env.HOME || require('node:os').homedir(), '.claude'));
  if (!p.startsWith(base + path.sep)) return false;
  const rel = path.relative(base, p).split(path.sep);
  if (rel[0] === 'hooks') return true;
  if (rel.length === 1) return /^settings[^/]*\.json$/.test(rel[0]);
  return rel[0] === 'plugins' && rel.slice(1, -1).includes('hooks');
}
// Credential-looking names (by file name only; contents are never read). Shared rule for copy grants.
const CRED_NAME = /credential|token|secret|passw(?:or)?d|api[-_]?key|oauth|auth\.json|\.netrc|\.pem$|\.key$|id_(?:rsa|dsa|ecdsa|ed25519)/i;
function copyItemOk(item) {
  if (typeof item !== 'string' || !item || item.startsWith('/') || item.startsWith('~') || /[*?\[\]{}$`\\\0]/.test(item)) return false;
  const segs = item.split('/');
  return segs.every((x) => x && x !== '.' && x !== '..' && !CRED_NAME.test(x));
}
// edit grants: exact absolute files (no globs, no credential names), a future expiry no more than 24 h after issue.
function editFileOk(f) {
  if (typeof f !== 'string' || !path.isAbsolute(f) || /[*?\[\]{}$`\\\0]/.test(f)) return false;
  return f.split('/').slice(1).every((x) => x && x !== '.' && x !== '..') && !CRED_NAME.test(path.basename(f));
}
// The card text itself declares the scope. One line, across question and background:
// AUTOPILOT-CLAUDE-HOME-GRANT {"option":"<chosen label>","mode":"edit|copy|usage|hooks-read|drift-md","hours":N,...}
const GRANT_MARK = 'AUTOPILOT-CLAUDE-HOME-GRANT';
const HOURS_CAP = { edit: 24, copy: 168, usage: 168, 'hooks-read': 168, 'drift-md': 168 };
// drift-md (card-bound): one command line and one file. The command is the whole string after trim.
const DRIFT_MD_CMD = 'fleet-drift --md-only';
function courierJson(result) {
  if (!result || result.status !== 0) return null;
  try {
    const out = JSON.parse(String(result.stdout || ''));
    return out && typeof out === 'object' && !Array.isArray(out) ? out : null;
  } catch { return null; }
}
function normAbs(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.split(path.sep).includes('..')) return null;
  return path.resolve(p);
}
function declarationFromCard(card) {
  if (!card || typeof card !== 'object') return null;
  if (typeof card.question !== 'string') return null;
  // courier omits background on a card without one; any other non-string shape fails closed
  if (card.background != null && typeof card.background !== 'string') return null;
  const q = card.question;
  const b = typeof card.background === 'string' ? card.background : '';
  const lines = `${q}\n${b}`.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith(GRANT_MARK));
  if (lines.length !== 1) return null;
  const rest = lines[0].slice(GRANT_MARK.length).trim();
  if (!rest.startsWith('{')) return null;
  let decl;
  try { decl = JSON.parse(rest); } catch { return null; }
  if (!decl || typeof decl !== 'object' || Array.isArray(decl)) return null;
  if (typeof decl.option !== 'string' || !decl.option || !Object.prototype.hasOwnProperty.call(HOURS_CAP, decl.mode)) return null;
  if (typeof decl.hours !== 'number' || !Number.isFinite(decl.hours) || decl.hours <= 0 || decl.hours > HOURS_CAP[decl.mode]) return null;
  const has = (k) => Object.prototype.hasOwnProperty.call(decl, k);
  if (decl.mode === 'edit') {
    if (!has('files') || has('items') || has('dest') || !Array.isArray(decl.files) || decl.files.some((f) => normAbs(f) == null)) return null;
  } else if (decl.mode === 'copy') {
    if (has('files') || !has('items') || !has('dest') || !Array.isArray(decl.items) || decl.items.some((i) => typeof i !== 'string') || normAbs(decl.dest) == null) return null;
  } else if (has('files') || has('items') || has('dest')) return null;
  return decl;
}
// Verify proves the (card, answer, sha) triple. Show's card text is what bounds mode, files, items, dest and expiry.
function grantScopeBound(grant, verify, show) {
  if (!verify || verify.outcome !== 'verified' || verify.card_id !== grant.card || verify.answer_id !== grant.answer) return false;
  if (!Object.prototype.hasOwnProperty.call(verify, 'free_text')) return false;
  if (!(verify.free_text == null || verify.free_text === '')) return false;
  if (typeof verify.card_revision !== 'number' || !Number.isFinite(verify.card_revision)) return false;
  if (!show || show.state !== 'answered' || !show.card || show.card.card_id !== grant.card) return false;
  if (show.card.card_revision !== verify.card_revision) return false;
  // Local show carries answer; a hub mirror has no answer object and binds by content sha.
  if (show.answer) {
    if (show.answer.card_id !== grant.card || show.answer.answer_id !== grant.answer) return false;
    if (show.answer.card_revision !== verify.card_revision) return false;
  } else if (show.answer_content_sha256 !== grant.content_sha256) return false;
  const decl = declarationFromCard(show.card);
  if (!decl || verify.option !== decl.option || decl.mode !== grant.mode) return false;
  const answered = Date.parse(verify.answered_at);
  if (!(answered > 0)) return false;
  const capMs = decl.hours * 3600000;
  if (!(Date.now() < answered + capMs)) return false;
  if (grant.expires_at != null) {
    const exp = Date.parse(grant.expires_at);
    if (!(exp > Date.now()) || exp > answered + capMs) return false;
  }
  if (grant.mode === 'edit') {
    const allowed = new Set(decl.files.map((f) => normAbs(f)));
    if (!grant.files.every((f) => allowed.has(normAbs(f)))) return false;
  }
  if (grant.mode === 'copy') {
    if (!grant.items.every((i) => decl.items.includes(i))) return false;
    if (normAbs(grant.dest) !== normAbs(decl.dest)) return false;
  }
  return true;
}
function cardDir() {
  const os = require('node:os');
  const dir = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'autopilot', 'card-exceptions');
  return dir;
}
// All courier-verified grants for a mode (first one only unless `all`). copy grants also need items, dest and a future expiry.
function cardGrants(wanted = 'usage', all = false) {
  const { spawnSync } = require('node:child_process');
  const dir = cardDir();
  let names; const found = [];
  try { names = fs.readdirSync(dir); } catch { return found; }
  for (const name of names) {
    if (!/^d-[0-9a-f]{8}\.json$/.test(name)) continue;
    try {
      const file = path.join(dir, name);
      const grant = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (grant.card !== name.slice(0, -5) || typeof grant.answer !== 'string' || !grant.answer ||
          !/^[0-9a-f]{64}$/.test(grant.content_sha256) || grant.mode !== wanted || typeof grant.verified_at !== 'string') continue;
      if ((wanted === 'hooks-read' || wanted === 'copy' || wanted === 'edit' || wanted === 'drift-md') && !(Date.parse(grant.expires_at) > Date.now())) continue;   // these grants must carry a future expiry
      if (wanted === 'copy' && !(Array.isArray(grant.items) && grant.items.length && grant.items.every(copyItemOk) &&
          typeof grant.dest === 'string' && path.isAbsolute(grant.dest))) continue;
      if (wanted === 'edit' && !(Array.isArray(grant.files) && grant.files.length && grant.files.every(editFileOk) &&
          Date.parse(grant.issued_at) > 0 && Date.parse(grant.expires_at) - Date.parse(grant.issued_at) <= 864e5 + 1000)) continue;
      // Exit code alone does not authorize: the scope has to be the one line on the verified card.
      const fleet = process.env.AUTOPILOT_FLEET_BIN || 'fleet';
      const verify = courierJson(spawnSync(fleet,
        ['decision', 'verify', grant.card, grant.answer, '--content-sha256', grant.content_sha256],
        { timeout: 3000, encoding: 'utf8' }));
      if (!verify) continue;
      const show = courierJson(spawnSync(fleet, ['decision', 'show', grant.card, '--json'], { timeout: 3000, encoding: 'utf8' }));
      if (!grantScopeBound(grant, verify, show)) continue;
      grant.verified_at = new Date().toISOString();
      fs.writeFileSync(file, JSON.stringify(grant), { mode: 0o600 });
      found.push(grant);
      if (!all) return found;
    } catch { /* Invalid or inaccessible grants never authorize. */ }
  }
  return found;
}
function cardGrantAllowed(wanted = 'usage') { return cardGrants(wanted).length > 0; }
// Real config dir: the same root the guard already protects (HOME/.claude, realpath).
function realConfigDir() {
  const home = realOrLexical(process.env.HOME || require('node:os').homedir());
  return realOrLexical(path.join(home, '.claude'));
}
function driftMdPath() { return path.join(realConfigDir(), 'CLAUDE.md'); }
function driftCommandExact(command) { return typeof command === 'string' && command.trim() === DRIFT_MD_CMD; }
// Fail closed, no shell emulation: any command whose text (quotes, backslashes and line continuations removed) contains the
// name is treated as an invocation, unless it is ONE plain inspection command (first word below, no shell metacharacter anywhere).
// So "echo fleet-drift" and "rg fleet-drift hooks" pass; every spelling that could execute it is denied without the exact grant.
const DRIFT_INSPECT_WORDS = new Set(['echo', 'printf', 'rg', 'grep', 'ugrep', 'ls', 'wc', 'head', 'tail', 'man', 'which', 'type', 'git']);
// 守門修正
const DRIFT_RESERVED = new Set('for while until if case select do done then else elif fi esac { } ! [[ time coproc function'.split(' '));
const DRIFT_GIT_READS = new Set('add blame diff grep log ls-files ls-tree rev-parse show status'.split(' '));
function driftBare(src) {
  let out = '';
  let q = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\' && q !== "'") { out += 'qq'; i++; continue; }
    if (q) { if (c === q) q = ''; out += 'q'; continue; }
    if (c === "'" || c === '"') { q = c; out += 'q'; continue; }
    out += c;
  }
  return q ? null : out;
}
function driftExpands(text) {
  let q = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q === "'") { if (c === q) q = ''; continue; }
    if (c === '$' || (c === '\\' && text[i + 1] === '$')) return true;
    if (c === '\\') { i++; continue; }
    if (q) { if (c === q) q = ''; continue; }
    if (c === "'" || c === '"') q = c;
  }
  return false;
}
function driftArgs(text) {
  return text.trim().split(/\s+/).map((w) => w.replace(/["'\\]/g, ''));
}
const DRIFT_GREP_LONG = ['--filter', '--pager', '--view', '--config'];
function driftOptionsOk(cmd, args) {
  if (cmd === 'printf') return !args.some((a) => a.startsWith('-v'));
  if (cmd === 'man') return !args.some((a) => a.startsWith('-'));
  if (cmd === 'rg') return !args.some((a) => /^--(?:pre|hostname-bin)(?:=|$)/.test(a));
  if (cmd === 'grep' || cmd === 'ugrep') {
    return !args.some((a) => {
      if (a.startsWith('---') || /^-[A-Za-z]*Q/.test(a)) return true;
      const name = a.split('=')[0];
      return name.startsWith('--') && name.length > 2 && DRIFT_GREP_LONG.some((o) => o.startsWith(name));
    });
  }
  if (cmd === 'git') {
    if (args.some((a) => a === '-c' || /^--(?:exec-path|config-env)/.test(a))) return false;
    const sub = args[0] === '-C' ? args[2] : args[0];
    if (!DRIFT_GIT_READS.has(sub)) return false;
    return !args.some((a) => /^--(?:op|ex)/.test(a) || (sub === 'grep' && /^-[A-Za-z]*O/.test(a)));
  }
  return true;
}
function driftStageOk(text, sedAllowed) {
  const bare = driftBare(text);
  if (bare === null || text.includes('$') || /[>{]/.test(bare)) return false;
  const cmd = text.trim().split(/\s+/)[0];
  const args = driftArgs(text).slice(1);
  if (cmd === 'sed') {
    return sedAllowed && args[0] === '-n' && /^(?:(?:\d+|\/[^/]*\/)(?:,(?:\d+|\/[^/]*\/))?)?p$/.test(args[1] || '')
      && !args.slice(2).some((a) => a.startsWith('-'));
  }
  return DRIFT_INSPECT_WORDS.has(cmd) && driftOptionsOk(cmd, args);
}
function driftDownstreamOk(text) {
  const bare = driftBare(text);
  if (bare === null || driftExpands(text) || /[>{]/.test(bare)) return false;
  const cmd = text.trim().split(/\s+/)[0];
  return DRIFT_INSPECT_WORDS.has(cmd) && driftOptionsOk(cmd, driftArgs(text).slice(1));
}
function driftGitConfigured(text) {
  const ws = driftArgs(text);
  if (ws[0] !== 'git' && DRIFT_INSPECT_WORDS.has(ws[0])) return false;
  const at = ws.findIndex((w) => /(?:^|\/)git$/.test(w));
  if (at < 0) return false;
  return ws.slice(at + 1).some((a) => a === '-c' || a.startsWith('--config-env'));
}
function mentionsFleetDrift(command) {
  if (typeof command !== 'string') return false;
  const joined = command.replace(/\\\n/g, '');
  const flat = joined.replace(/["'\\]/g, '');
  if (!/fleet-drift/.test(flat)) return false;
  if (/\$\(|`|<\(|>\(|<<|-exec|\b(?:eval|source|alias|xargs|exec|function)\b/.test(flat)) return true;
  if (/(?:^|[\s;&|(])[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=[^\s;&|]*fleet-drift/.test(flat)) return true;
  const bare = driftBare(joined);
  if (bare === null || /[()#]/.test(bare) || /(?:^|[\s;&|])[{}](?=$|[\s;&|])/.test(bare)) return true;
  if ([...bare.matchAll(/\$/g)].some((m) => /['"]/.test(joined[m.index + 1] || ''))) return true;
  const segs = require('../scripts/lib/bash-launch-rules.js').segments(joined.replace(/(\|&?|&&)\s*\n\s*/g, '$1 '));
  if (segs.some((g) => DRIFT_RESERVED.has(g.text.split(/\s+/)[0]))) return true;
  if (segs.some((g) => driftGitConfigured(g.text))) return true;
  const names = (text) => text.replace(/["'\\]/g, '').includes('fleet-drift');
  let seen = false;
  for (let i = 0; i < segs.length; i++) {
    if (!names(segs[i].text)) continue;
    seen = true;
    if (!driftStageOk(segs[i].text, true)) return true;
    for (let j = i + 1; j < segs.length && segs[j - 1].pipe && segs[j].pipe && !segs[j].cond && segs[j].list === segs[j - 1].list; j++) {
      if (!(names(segs[j].text) ? driftStageOk(segs[j].text, false) : driftDownstreamOk(segs[j].text))) return true;
    }
  }
  return !seen;
}
// The ids come from the grant file the courier just re-verified, never from a literal in this check.
function logDriftUse(grant) {
  let file;
  try { file = require('./_shared/hook-log.js').logPath(); } catch (e) {
    process.stderr.write(`claude-home-read-guard: cannot record drift-md grant: ${e.message}\n`);
    return false;
  }
  if (!file) return false;
  const line = `${JSON.stringify({ hook: 'claude-home-read-guard', rule: 'drift-md', decision: 'allow', intercepted: false, card: grant.card, answer: grant.answer, at: new Date().toISOString() })}\n`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, line, { mode: 0o600 });
    return true;
  } catch (e) {
    process.stderr.write(`claude-home-read-guard: cannot record drift-md grant: ${e.message}\n`);
    return false;
  }
}
function driftGrantUsed() {
  const grants = cardGrants('drift-md', true);
  if (!grants.length) return false;
  return logDriftUse(grants[0]);
}
// Card-bound edit exception: read AND write of exactly the listed files, nothing else under the config dir.
function editGrantCovers(p) { return cardGrants('edit', true).some((g) => g.files.some((f) => realOrLexical(f) === p)); }
// Card-bound copy exception: read-only, whole-command shape check. Only a single plain tar -c / find (names only) / sha256sum whose
// every source operand sits inside a granted item may pass; the archive must land inside the granted dest. Anything unparsed is refused.
function tarGlobRe(pat) { return new RegExp('^' + pat.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\[/g, '\\[').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'); }
function memberExcluded(member, pats) {
  const segs = member.split('/').filter(Boolean);
  for (let end = 1; end <= segs.length; end++) for (let start = 0; start < end; start++) {
    const sub = segs.slice(start, end).join('/');
    if (pats.some((re) => re.test(sub))) return true;
  }
  return false;
}
function credNamesUnder(dir, limit = 100000) {
  const out = []; let seen = 0; const stack = [''];
  while (stack.length) {
    const rel = stack.pop(); let ents;
    try { ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return null; }
    for (const e of ents) {
      if (++seen > limit) return null;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (CRED_NAME.test(e.name)) out.push(r);
      if (e.isDirectory()) stack.push(r);
    }
  }
  return out;
}
function copyCommandAllowed(command, payload, grant) {
  if (typeof command !== 'string' || /[;&|<>`\n\r()$\\]/.test(command)) return false;
  const ws = words(command); if (!ws.length) return false;
  const cwd = payload.cwd || process.cwd();
  const home = realOrLexical(process.env.HOME || require('node:os').homedir());
  const base = realOrLexical(path.join(home, '.claude'));
  const items = grant.items.map((i) => realOrLexical(path.join(base, i)));
  const dest = realOrLexical(grant.dest);
  if (configRoot(dest, protectedHomes())) return false;
  const bad = (x) => /[*?\[\]{}]/.test(x) || x.split('/').includes('..');
  const sourceOk = (operand, dir) => {
    if (!operand || operand === '-' || operand.startsWith('-') || bad(operand)) return null;
    const p = expand(operand, dir);
    const item = items.find((it) => p === it || p.startsWith(it + path.sep));
    if (!item) return null;
    if (path.relative(item, p).split(path.sep).some((x) => x && CRED_NAME.test(x))) return null;
    return p;
  };
  const cmd = ws[0]; const args = ws.slice(1);
  if (cmd === 'sha256sum') {
    const ops = args.filter((a) => !['-b', '--binary', '-t', '--text', '--tag', '-z', '--zero'].includes(a));
    return ops.length > 0 && ops.every((o) => sourceOk(o, cwd) !== null);
  }
  if (cmd === 'find') {
    let i = 0; const roots = [];
    while (i < args.length && !/^(?:-|!$)/.test(args[i])) roots.push(args[i++]);
    if (!roots.length || !roots.every((r) => sourceOk(r, cwd) !== null)) return false;
    for (; i < args.length; i++) {
      const a = args[i];
      if (['-print', '-print0', '-not', '!'].includes(a)) continue;
      if (['-type', '-name', '-iname', '-path', '-maxdepth', '-mindepth'].includes(a) && i + 1 < args.length) { i++; continue; }
      return false;
    }
    return true;
  }
  if (cmd !== 'tar') return false;
  let create = false; let archive = null; let dir = cwd; const excludes = []; const operands = [];
  const queue = args.slice(); let first = true; let endOpts = false;
  const next = () => queue.shift();
  while (queue.length) {
    const a = next();
    if (endOpts || a === '-' || !a.startsWith('-') && !(first && /^[A-Za-z]+$/.test(a))) { operands.push({ a, dir }); first = false; continue; }
    if (a === '--') { endOpts = true; first = false; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('='); const name = a.slice(2, eq < 0 ? undefined : eq);
      const val = () => (eq >= 0 ? a.slice(eq + 1) : next());
      if (name === 'create') create = true;
      else if (['gzip', 'bzip2', 'xz', 'verbose', 'preserve-permissions', 'numeric-owner'].includes(name) && eq < 0) { /* harmless */ }
      else if (name === 'file') { const v = val(); if (typeof v !== 'string' || archive) return false; archive = v; }
      else if (name === 'directory') { const v = val(); if (typeof v !== 'string' || operands.length) return false; dir = expand(v, dir); }
      else if (name === 'exclude') { const v = val(); if (typeof v !== 'string') return false; excludes.push(tarGlobRe(v)); }
      else return false;
      first = false; continue;
    }
    const cluster = first && !a.startsWith('-') ? a : a.slice(1); first = false;
    for (let n = 0; n < cluster.length; n++) {
      const ch = cluster[n];
      if (ch === 'c') create = true;
      else if ('zjJvp'.includes(ch)) continue;
      else if (ch === 'f' || ch === 'C') {
        if (n !== cluster.length - 1) return false;
        const v = next(); if (typeof v !== 'string') return false;
        if (ch === 'f') { if (archive) return false; archive = v; }
        else { if (operands.length) return false; dir = expand(v, dir); }
      } else return false;
    }
  }
  if (!create || !archive || archive === '-' || !path.isAbsolute(unquote(archive).replace(/^~(?=\/|$)/, home)) || !operands.length) return false;
  const arch = expand(archive, cwd);
  if (arch !== dest && !arch.startsWith(dest + path.sep)) return false;
  for (const { a, dir: d } of operands) {
    const p = sourceOk(a, d); if (!p) return false;
    let st; try { st = fs.lstatSync(p); } catch { return false; }
    if (st.isDirectory()) {
      const creds = credNamesUnder(p); if (!creds) return false;
      const stem = path.normalize(a).replace(/\/+$/, '');
      if (creds.some((c) => !memberExcluded(`${stem}/${c}`, excludes))) return false;
    }
  }
  return true;
}
function projectRoot(payload) {
  const project = process.env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd();
  const hash = path.resolve(project).replace(/[^a-zA-Z0-9]/g, '-');
  return path.join(seatConfigDir(), 'projects', hash);
}
// d-522f32f4 covers the seat's own sessions even when the tool ran from another cwd
// (e.g. a jq against the transcript while cd'd elsewhere): the session's project is
// CLAUDE_PROJECT_DIR, or any ancestor of the cwd, not just the cwd itself.
function ownProjectRoots(payload) {
  const home = realOrLexical(process.env.HOME || require('node:os').homedir());
  const cfg = seatConfigDir();
  const dirs = [];
  if (process.env.CLAUDE_PROJECT_DIR) dirs.push(path.resolve(process.env.CLAUDE_PROJECT_DIR));
  let cur = path.resolve(payload.cwd || process.cwd());
  const stop = path.resolve(home);
  for (;;) {
    dirs.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur || parent === stop) break;
    cur = parent;
  }
  return dirs.map((d) => path.join(cfg, 'projects', d.replace(/[^a-zA-Z0-9]/g, '-')));
}
// The kind of path seen so far, for the event rows: a name from this list, never the path. The last one that applies stays.
const PATH_CLASSES = ['not_parsed', 'general', 'unresolved', 'ancestor', 'session', 'seat_config', 'operator_config', 'card_file', 'key_file'];
let seenClass = 0;
function pathClass(p, homes) {
  if (isUnresolvedPath(p) || !path.isAbsolute(p)) return 'unresolved';
  if (p === driftMdPath()) return 'card_file';
  const home = configRoot(p, homes);
  if (!home) return ancestorOfHome(p, homes) ? 'ancestor' : 'general';
  if (CRED_NAME.test(path.basename(p))) return 'key_file';
  const red = redlineAccounts();
  if (red.includes('*') || red.includes(path.basename(home))) return 'operator_config';
  return /\/projects(\/|$)/.test(p) ? 'session' : 'seat_config';
}
function noteClass(name) {
  const at = PATH_CLASSES.indexOf(name);
  if (at <= seenClass) return;
  seenClass = at;
  require('./_shared/guard-progress.js').report({ path_class: name });
}
function targetDecision(raw, payload, { write = false, hooksRead = true, homes = null, cfgDirs = null, resolved = false, variant = false, home = null, namesOnly = false } = {}) {
  if (typeof raw !== 'string' || !raw) return null;
  if (!resolved && !variant) {
    if (opaqueAdjacentProtected(raw)) { if (!deniedTrigger.has(raw)) deniedTrigger.set(raw, raw); return raw; }
    for (const v of expandArgVariants(raw, home)) {
      const hit = targetDecision(v, payload, { write, hooksRead, homes, cfgDirs, home, namesOnly, variant: true });
      if (hit) { if (!deniedTrigger.has(hit)) deniedTrigger.set(hit, raw); return hit; }
    }
    return null;
  }
  const p = resolved ? raw : expand(raw, payload.cwd || process.cwd(), home);
  if (isUnresolvedPath(p)) { noteClass('unresolved'); return p; }
  const resolvedHomes = homes || protectedHomes();
  const root = configRoot(p, resolvedHomes, cfgDirs);
  if (!root) { if (!seenClass) noteClass('general'); return null; }
  noteClass(pathClass(p, resolvedHomes));
  if (ownSeatConfigRead(p, write, namesOnly)) return null;
  const mode = process.env.AUTOPILOT_CLAUDE_HOME_EXCEPTION;
  for (const own of ownProjectRoots(payload)) {
    if (exceptionAllows(p, own, write, mode)) return null;
    if (!write && mode !== 'usage' && exceptionAllows(p, own, false, 'usage') && cardGrantAllowed('usage')) return null;
  }
  if (!write && hooksRead && hooksReadScope(p) && cardGrantAllowed('hooks-read')) return null;
  if (editGrantCovers(p)) return null;
  return p;
}
const HAS_GLOB = /[*?[\]{}]|[!+@]\(/;
// 01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋三（行程狀態唯讀查詢）：只看 /proc/<pid>/cwd、exe、fd/<n> 這條連結
// 指到哪裡、不跟過去的 ls 與 stat。ls 要帶 -l 或 -d 才不跟連結；-L、-H、-R、結尾斜線與連結底下的
// 路徑都不算，照原本的判法。fd 目錄本身列出來的也只是連結。
const PROC_LINK_RE = /^\/proc\/[0-9*?[\]!-]+\/(?:cwd|exe|fd\/[0-9*]+)$/;
const PROC_FD_DIR_RE = /^\/proc\/[0-9*?[\]!-]+\/fd\/?$/;
function procLinkStatusOnly(cmd, args, arg) {
  const opts = args.filter((a) => a.startsWith('-'));
  if (cmd === 'readlink') return args.length > 0 && args.every((a) => PROC_LINK_RE.test(a));
  if (cmd === 'stat') return PROC_LINK_RE.test(arg) && !opts.some((o) => /^-[A-Za-z]*L|^--d/.test(o));
  if (cmd === 'find') return PROC_FD_DIR_RE.test(arg) || PROC_LINK_RE.test(arg);
  if (cmd !== 'ls' || !opts.every((o) => /^-[ldaAhnogtrS1iU]+$/.test(o))) return false;
  return PROC_FD_DIR_RE.test(arg) || (PROC_LINK_RE.test(arg) && opts.some((o) => /[ld]/.test(o)));
}
// 上面的例外只給「整條命令看得懂」的：只由 ls、stat、readlink、不執行也不寫檔的 find，和純文字篩選組成。
// 有函式、alias、變數、替換、括號、別的命令、巢狀 shell，或任何認不得的，都不給例外。
const FIND_STATUS_OPTIONS = new Set('-lname -ilname -name -iname -path -ipath -type -printf -print -print0 -ls -maxdepth -mindepth -mount -xdev -o -a -not'.split(' '));
function procStatusCommand(command) {
  let quotedOption = false;
  const text = String(command).replace(/'([^']*)'|"([^"$`\\]*)"/g, (m, a, b) => { if (/^-/.test(a ?? b)) quotedOption = true; return 'Q'; })
    .replace(/(^|\s)(?:2>&1|[12&]?>{1,2}\s*\/dev\/null)(?=[\s;|&]|$)/g, '$1 ');
  if (quotedOption || /[`$(){}<>\\'"#]|(?:^|[^&])&(?:[^&]|$)/.test(text)) return false;
  return text.split(/&&|\|\||[;|\n]/).filter((part) => part.trim()).every((part) => {
    const [name, ...args] = part.trim().split(/\s+/);
    if (name === 'find') return args.every((a) => !a.startsWith('-') || /^-\d+$/.test(a) || FIND_STATUS_OPTIONS.has(a));
    if (TEXT_FILTERS.has(name)) return !args.some((a) => /^(?:-[A-Za-z]*o|--out|--files0)/.test(a) && name !== 'grep' && name !== 'egrep');
    return ['ls', 'stat', 'readlink'].includes(name);
  });
}
// 這次判定看過的 shell 文字（整條命令、替換、巢狀 -c、被載入或執行的腳本）裡，被函式或 alias 蓋掉的命令名。
// 只認命令名的放寬都要先問它：名字被蓋掉，就不知道實際跑什麼，照沒有放寬時判。'*' 是有載入檔讀不到。
let redefinedNames = new Set();
function noteRedefinitions(command) {
  const src = command.replace(/\\\n/g, '').replace(/['"\\]/g, '');
  for (const m of src.matchAll(/(?:^|[^\w.$-])([A-Za-z_][\w-]*)\s*\(\s*\)/g)) redefinedNames.add(m[1]);
  for (const m of src.matchAll(/\bfunction\s+([\w-]+)/g)) redefinedNames.add(m[1]);
  if (/\balias\b|\bBASH_ALIASES\b/.test(src)) for (const m of src.matchAll(/([\w-]+)\]?\+?=/g)) redefinedNames.add(m[1]);
  for (const m of src.matchAll(/\bhash\s+-\w*p\b([^\n;|&]*)/g)) for (const w of words(m[1])) redefinedNames.add(w);
}
function commandRedefined(name) { return redefinedNames.has(name) || redefinedNames.has('*'); }
// readlink 只印連結指到哪裡。只有運算元是別的行程的 /proc 連結時才判：輸出再交給別的命令時，等於讀那個檔。
// 有這種運算元就回傳全部運算元（絕對路徑，結尾斜線保留），沒有回 null。
function readlinkProcOperands(args, cwd) {
  const all = splitRedirects(args).words.filter((a) => a && !a.startsWith('-'))
    .map((a) => path.resolve(cwd, a) + (a.endsWith('/') ? '/' : ''));
  return all.some((a) => /^\/proc\/[0-9*?[\]!-]+\//.test(a)) ? all : null;
}
// 這一段的輸出只給終端機，或只經過下列篩選與計數（不會被拿去當路徑再讀一次）。
const TEXT_FILTERS = new Set(['grep', 'egrep', 'wc', 'head', 'tail', 'sort', 'uniq', 'cut']);
function outputOnlyFiltered(parts, si) {
  for (let i = si; i < parts.length; i++) {
    const text = parts[i].text.replace(/(?:^|\s)(?:2>&1|[12&]?>\s*\/dev\/null)(?=\s|$)/g, ' ');
    if (/[<>`]|\$\(/.test(text) || (i > si && (!TEXT_FILTERS.has(words(text)[0]) || commandRedefined(words(text)[0])))) return false;
    if (parts[i].sep !== '|') return true;
  }
  return true;
}
// Bash brace-expands `{...}` only when it holds a top-level `,` or `..`; `try{a()}catch{}` or a `${V:+x` fragment is a literal word.
// Such a word is judged as the exact path it names, never walked as a glob (a walk past its deadline fails closed).
const deadlineLogged = new Set();
function logDeadlineLiteral(payload, deadline) {
  const key = `${payload.scriptPath || '?'}\0${deadline}`;
  if (deadlineLogged.has(key)) return;
  deadlineLogged.add(key);
  const ms = Date.now() - (deadline - GLOB_EXPAND_TIMEOUT_MS);
  try { require('./lib/gate-mode.js').recordGate('claude-home-read-guard', `deadline_literal script=${payload.scriptPath || '?'} lines=${payload.scriptLines ?? '?'} ms=${ms}`); } catch { /* logging never changes the verdict */ }
}
function literalBracesOnly(s) {
  if (/[*?[\]]|[!+@]\(/.test(s)) return false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '{') continue;
    let d = 0;
    for (let j = i; j < s.length; j++) {
      if (s[j] === '{') d++;
      else if (s[j] === '}') { if (--d === 0) break; }
      else if (d === 1 && (s[j] === ',' || (s[j] === '.' && s[j + 1] === '.'))) return false;
    }
  }
  return true;
}
function expandGlobBraces(pat) {
  const m = /\{([^{}]+)\}/.exec(pat);
  if (!m) return [pat];
  const out = [];
  const head = pat.slice(0, m.index);
  const tail = pat.slice(m.index + m[0].length);
  for (const alt of m[1].split(',')) {
    for (const rest of expandGlobBraces(head + alt + tail)) {
      out.push(rest);
      if (out.length >= 64) return out;
    }
  }
  return out;
}
function globSegToRe(pat) {
  let re = '^';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[') {
      const end = pat.indexOf(']', i + 1);
      if (end > i) {
        let cls = pat.slice(i + 1, end);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        re += `[${cls}]`;
        i = end;
      } else re += '\\[';
    } else if (/[.+^${}()|\\]/.test(c)) re += '\\' + c;
    else re += c;
  }
  re += '$';
  try { return new RegExp(re); } catch { return /.*/; }
}
// Shell dot-name semantics apply to Bash globs only; the Glob tool matches dot-names with a bare wildcard.
let globShellDots = true;
// Known limit: this guard is literal static analysis of the command text. It does not defend against eval, variables
// that assemble a command, or shell options set in a way the text does not show; the real boundary is the sandbox.
// A command that turns on dotglob (shopt / set -o / SHELLOPTS / BASHOPTS) makes a bare `*` match dot-names.
let cmdDotglob = false;
const DOTGLOB_RE = /(?:\bshopt\b[^;\n&|]*\s-s\b[^;\n&|]*\bdotglob\b|\bset\b[^;\n&|]*-o\s+dotglob\b|\bbash\b[^;\n&|]*\s-[A-Za-z]*O\s+dotglob\b|\b(?:SHELLOPTS|BASHOPTS)=[^\s;]*dotglob)/;
// The shell drops quotes and backslashes before it reads the option name ('dotglob', dot"glob", $'dotglob'), so the
// text is also tested without them.
function bareShellText(command) { return String(command).replace(/\\\n/g, '').replace(/\$(?=['"])|['"\\]/g, ''); }
function dotglobOn(command) { return DOTGLOB_RE.test(command) || DOTGLOB_RE.test(bareShellText(command)) || /dotglob/.test(`${process.env.SHELLOPTS || ''}:${process.env.BASHOPTS || ''}`); }
// True when some command's stdout may feed another reader: a pipe, process substitution, or command substitution
// (outside single quotes). The names-only exemptions (ls of the own config dir, find over the own home) never apply then,
// since `find ... | xargs cat` would turn listed names into reads.
function stdoutComposed(command) {
  let q = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && q !== "'") { i++; continue; }
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === "'" && !q) { q = "'"; continue; }
    if (c === '"') { q = q === '"' ? '' : '"'; continue; }
    if (c === '`') return true;
    if (c === '$' && command[i + 1] === '(') return true;
    if (!q) {
      if ((c === '<' || c === '>') && command[i + 1] === '(') return true;
      if (c === '|' && command[i + 1] !== '|' && command[i - 1] !== '|' && command[i - 1] !== '>') return true;
    }
  }
  return false;
}

// A group (`{ ...; }` brace group, `( ... )` subshell) hides its inner commands from the per-segment
// judgment: the pipe that consumes the group's stdout sits next to the group's CLOSER, never next to an
// inner command, so `{ find x; } | xargs cat` and `( find x ) | xargs cat` judged the find uncomposed or
// not at all (readgroup1224). A group is composed when its closer is followed by a pipe (`|`, `|&`) or an
// output redirect (`>`, `>>`, `2>`, `&>` ...); a group nested inside a composed group inherits the outer
// consumer (巢狀群組照樣往外看). Returns the [start, end) spans of composed groups over the raw text.
// Quotes, escapes and comments follow the same rules as splitCommandsWithSeps; an unterminated group has
// no closer and yields no span.
function composedGroupSpans(src) {
  const groups = [];
  const stack = [];
  let quote = ''; let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (escaped) { escaped = false; continue; }
    if (c === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    // A `#` at the start of a word comments out the rest of the line: its pipes and braces are not commands.
    if (c === '#' && (i === 0 || /\s/.test(src[i - 1]))) { while (i + 1 < src.length && src[i + 1] !== '\n') i++; continue; }
    if (c === '{' || c === '(') { stack.push({ at: i, ch: c }); continue; }
    if (c !== '}' && c !== ')') continue;
    const open = stack[stack.length - 1];
    if (!open || open.ch !== (c === '}' ? '{' : '(')) continue;
    stack.pop();
    // What follows the closer decides (readgroup2-1224 follow-up): skip past whitespace, backslash-newline
    // continuations and redirections (operator + target word) — but a REAL newline ends the command, so
    // `> new.log` on the next line is its own command and consumes nothing. Composed when a pipe, `&&` or
    // `&` is reached, or when a STDOUT redirect (`>`, `>>`, `1>`, `&>`, `>|`) is among what was skipped;
    // `2>`, `2>>`, `<`, `<<<` do not consume the group's stdout (`( … ) 2>/dev/null` alone is not composed).
    // `&&`/`&` keep the treatment they already had; `; a | b` after a group starts a new command and does
    // not consume this group's output.
    let j = i + 1;
    let stdoutRedir = false;
    while (j < src.length) {
      const c = src[j];
      if (c === '\\' && src[j + 1] === '\n') { j += 2; continue; }
      if (c === '\n') break;
      if (/\s/.test(c)) { j++; continue; }
      const op = /^(?:&>>?|\d*[<>]+[|&]?)/.exec(src.slice(j, j + 4));
      if (!op) break;
      if (!op[0].includes('<')) {
        const fd = (op[0].match(/^\d+/) || [''])[0];
        if (op[0][0] === '&' || fd === '' || fd === '1') stdoutRedir = true;
      }
      j += op[0].length;
      // The redirect's target word: quoted chunks taken whole, otherwise chars up to whitespace or a
      // command separator. Only wide enough to reach what follows the redirection.
      while (j < src.length && ((/\s/.test(src[j]) && src[j] !== '\n') || (src[j] === '\\' && src[j + 1] === '\n'))) j++;
      let q = '';
      while (j < src.length) {
        const w = src[j];
        if (q) { if (w === '\\' && q === '"') { j += 2; continue; } if (w === q) q = ''; j++; continue; }
        if (w === '"' || w === "'") { q = w; j++; continue; }
        if (/\s/.test(w) || w === ';' || w === '|' || w === '&') break;
        j++;
      }
    }
    groups.push({ start: open.at, end: i + 1, composed: stdoutRedir || (j < src.length && (src[j] === '|' || src[j] === '&')) });
  }
  // Inherit outward-in: every group nested inside a composed group is judged by the outer consumer too.
  for (;;) {
    let changed = false;
    for (const g of groups) {
      if (g.composed) continue;
      for (const h of groups) {
        if (h !== g && h.composed && h.start < g.start && g.end < h.end) { g.composed = true; changed = true; break; }
      }
    }
    if (!changed) break;
  }
  return groups.filter((g) => g.composed);
}
// The working directory a composed group's inner text is judged against: the `cd`s that precede the
// group opener count too (`cd <home> && ( cat .claude/settings.json ) | head` reads the config dir
// relative to the cd'd home, readgroup2-1224 follow-up). Mirrors the segment loop's own `cd` tracking:
// expand the target against the running cwd, and a target landing on a protected config root decides
// the directory outright. A target that cannot be resolved stays lexical through expand — the same
// treatment plain commands already get.
function cwdBeforeGroup(prefix, payload, homes) {
  let cwd = payload.cwd || process.cwd();
  let entered = null;
  for (const part of splitCommandsWithSeps(prefix)) {
    // A `cd` right after a shell keyword (`then`, `do`, `else`) still moves the group's directory:
    // strip the keyword before word-taking so `then cd <home>` is read as a cd (readgroup3-1224).
    const ws = words(part.text.replace(/^\s*(?:then|do|else)\s+/, ''));
    if (ws[0] !== 'cd') continue;
    const target = ws[1] === '--' ? ws[2] : ws[1];
    if (!target) { cwd = realOrLexical(process.env.HOME || require('node:os').homedir()); continue; }
    if (/^(?:&>>?|\d*>[>|]?|\d*<)/.test(target)) continue;
    const p = expand(target, cwd);
    if (configRoot(p, homes)) entered = p; else cwd = p;
  }
  return entered || cwd;
}
const globSegCache = new Map();
function globSegAlts(patSeg) {
  let c = globSegCache.get(patSeg);
  if (!c) { c = expandGlobBraces(patSeg).map((a) => ({ dot: a.startsWith('.'), re: globSegToRe(a) })); globSegCache.set(patSeg, c); }
  return c;
}
function globSegMatches(patSeg, literal) {
  if (patSeg === '**') return true;
  if (/[!+@]\(/.test(patSeg)) return true;
  const alts = globSegAlts(patSeg);
  if (alts.length >= 64) return true;
  // Shell semantics: an alternative that does not start with a literal dot never matches a dot-name.
  return alts.some((a) => (!globShellDots || !literal.startsWith('.') || a.dot) && a.re.test(literal));
}
function globPathCanReach(patSegs, targetSegs, allowAncestor = false) {
  const seen = new Set();
  const walk = (pi, ti) => {
    if (ti === targetSegs.length) return true;
    if (pi === patSegs.length) return allowAncestor;
    const key = `${pi}:${ti}`;
    if (seen.has(key)) return false;
    seen.add(key);
    // A globstar is a segment that is exactly `**`. A longer segment that merely
    // contains those letters (`** write note *` from a JSDoc opener) is not one.
    if (patSegs[pi] === '**') return true;
    return globSegMatches(patSegs[pi], targetSegs[ti]) && walk(pi + 1, ti + 1);
  };
  return walk(0, 0);
}
function shortFlag(arg, flag) { return /^-[A-Za-z]+$/.test(arg) && arg.slice(1).includes(flag); }
const OPERAND_OPTIONS = {
  grep: { value: { e: 'pattern', regexp: 'pattern', f: 'pattern-path', file: 'pattern-path', g: 'glob', glob: 'glob', include: 'glob', exclude: 'glob', 'exclude-dir': 'glob', m: 'value', A: 'value', B: 'value', C: 'value', 'max-count': 'value', 'after-context': 'value', 'before-context': 'value', context: 'value' } },
  egrep: { value: { e: 'pattern', regexp: 'pattern', f: 'pattern-path', file: 'pattern-path', g: 'glob', glob: 'glob', include: 'glob', exclude: 'glob', 'exclude-dir': 'glob', m: 'value', A: 'value', B: 'value', C: 'value', 'max-count': 'value', 'after-context': 'value', 'before-context': 'value', context: 'value' } },
  rg: { value: { e: 'pattern', regexp: 'pattern', f: 'pattern-path', file: 'pattern-path', g: 'glob', glob: 'glob', include: 'glob', exclude: 'glob', 'max-count': 'value', 'after-context': 'value', 'before-context': 'value', context: 'value', maxdepth: 'value', threads: 'value', type: 'value', t: 'value', T: 'value', A: 'value', B: 'value', C: 'value', m: 'value', j: 'value', M: 'value', 'type-add': 'value', 'type-not': 'value' } },
  ugrep: { value: { e: 'pattern', regexp: 'pattern', f: 'pattern-path', file: 'pattern-path', g: 'glob', glob: 'glob', include: 'glob', exclude: 'glob', 'exclude-dir': 'glob', m: 'value', A: 'value', B: 'value', C: 'value', 'max-count': 'value', 'after-context': 'value', 'before-context': 'value', context: 'value' } },
  ag: { value: { e: 'pattern', regexp: 'pattern', f: 'pattern-path', file: 'pattern-path', g: 'glob', glob: 'glob', include: 'glob', exclude: 'glob', 'max-count': 'value', after: 'value', before: 'value', context: 'value', depth: 'value' } },
  sed: { value: { e: 'script', f: 'pattern-path', expression: 'script', file: 'pattern-path' } },
  // Interpreter -e/-c bodies are code, judged by textWriteDecision; never path operands (01M9KT26PG). Later argv stays a path.
  node: { value: { e: 'script', eval: 'script', p: 'script', print: 'script', r: 'path', require: 'path', import: 'path' } },
  python: { value: { c: 'script' } },
  python3: { value: { c: 'script' } },
  perl: { value: { e: 'script', E: 'script' } },
  ruby: { value: { e: 'script' } },
  awk: { value: { e: 'script', f: 'pattern-path', F: 'value', v: 'value', 'field-separator': 'value', assign: 'value' } },
  jq: { value: { f: 'pattern-path', 'from-file': 'pattern-path', arg: 'two-values', argjson: 'two-values', rawfile: 'name-path', slurpfile: 'name-path', argfile: 'path', 'run-tests': 'path' } },
};
function classifyOperands(program, args) {
  const table = OPERAND_OPTIONS[program]; const paths = []; const patterns = [];
  const takesValue = (kind) => kind === 'pattern' || kind === 'script' || kind === 'pattern-path' || kind === 'path' || kind === 'glob' || kind === 'value' || kind === 'two-values' || kind === 'name-path';
  const patternKind = (kind) => kind === 'pattern' || kind === 'script' || kind === 'pattern-path';
  const scanOptions = (onOption) => {
    let endOptions = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!endOptions && arg === '--') { endOptions = true; continue; }
      if (!endOptions && table && arg.startsWith('--')) {
        const eq = arg.indexOf('='); const name = arg.slice(2, eq < 0 ? undefined : eq); const kind = table.value[name];
        if (kind) {
          onOption(kind);
          if (eq < 0 && takesValue(kind) && i + 1 < args.length) {
            i++;
            if ((kind === 'two-values' || kind === 'name-path') && i + 1 < args.length) i++;
          }
          continue;
        }
      }
      if (!endOptions && table && /^-[^-]/.test(arg)) {
        for (let n = 1; n < arg.length; n++) {
          const kind = table.value[arg[n]]; if (!kind || !takesValue(kind)) continue;
          onOption(kind);
          if (!arg.slice(n + 1) && i + 1 < args.length) {
            i++;
            if ((kind === 'two-values' || kind === 'name-path') && i + 1 < args.length) i++;
          }
          break;
        }
        continue;
      }
    }
  };
  let patternGivingOption = false;
  scanOptions((kind) => { if (patternKind(kind)) patternGivingOption = true; });
  const noPattern = program === 'rg' && args.some((arg, index) => arg === '--files' || arg === '--type-list' || arg.startsWith('--files='));
  const hasPatternOption = patternGivingOption || noPattern;
  let firstNonOption = true; let endOptions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!endOptions && arg === '--') { endOptions = true; continue; }
    if (!endOptions && table && arg.startsWith('--')) {
      const eq = arg.indexOf('='); const name = arg.slice(2, eq < 0 ? undefined : eq); const kind = table.value[name];
      if (kind) {
        if (eq >= 0) {
          const value = arg.slice(eq + 1);
          if (kind === 'path' || kind === 'pattern-path') paths.push(value);
          else if (kind === 'pattern' || kind === 'script') patterns.push(value);
          else if (kind === 'name-path') { if (i + 1 < args.length) paths.push(args[++i]); }
        } else if (takesValue(kind) && i + 1 < args.length) {
          if (kind === 'path' || kind === 'pattern-path') paths.push(args[++i]);
          else if (kind === 'pattern' || kind === 'script') patterns.push(args[++i]);
          else if (kind === 'name-path') { i++; if (i + 1 < args.length) paths.push(args[++i]); }
          else if (kind === 'two-values') i += Math.min(2, args.length - i - 1);
          else i++;
        }
        continue;
      }
    }
    if (!endOptions && table && /^-[^-]/.test(arg)) {
      let consumed = false;
      for (let n = 1; n < arg.length; n++) {
        const kind = table.value[arg[n]]; if (!kind || !takesValue(kind)) continue;
        const attached = arg.slice(n + 1);
        if (attached) {
          if (kind === 'path' || kind === 'pattern-path') paths.push(attached);
          else if (kind === 'pattern' || kind === 'script') patterns.push(attached);
          else if (kind === 'name-path' && i + 1 < args.length) paths.push(args[++i]);
        } else if (i + 1 < args.length) {
          if (kind === 'path' || kind === 'pattern-path') paths.push(args[++i]);
          else if (kind === 'pattern' || kind === 'script') patterns.push(args[++i]);
          else if (kind === 'name-path') { i++; if (i + 1 < args.length) paths.push(args[++i]); }
          else if (kind === 'two-values') i += Math.min(2, args.length - i - 1);
          else i++;
        }
        consumed = true; break;
      }
      if (consumed) continue;
      if (arg !== '-') continue;
    }
    if (!endOptions && arg.startsWith('-') && arg !== '-') continue;
    if (firstNonOption) {
      firstNonOption = false;
      if (!hasPatternOption && !noPattern && ['jq', 'sed', 'awk', 'grep','egrep','rg','ugrep','ag'].includes(program)) { patterns.push(arg); continue; }
    }
    paths.push(arg);
  }
  return { paths, patterns };
}
function ancestorOfHome(p, homes) {
  const ancestors = new Set(['/', '/home', '/root']);
  for (const h of homes) {
    let cur = h; while (true) { ancestors.add(cur); const up = path.dirname(cur); if (up === cur) break; cur = up; }
    let rc = path.dirname(realOrLexical(path.join(h, '.claude')));
    while (true) { ancestors.add(rc); const up = path.dirname(rc); if (up === rc) break; rc = up; }
  }
  return ancestors.has(p);
}
// 讀取守門修正: brace alternatives and ranges expand on the whole word before any slash split.
const BRACE_EXPAND_CAP = 64;
function braceSequence(inner) {
  const m = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(inner) || /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(inner);
  if (!m) return null;
  const letters = /[A-Za-z]/.test(m[1]);
  if (letters && ((m[1] >= 'a') !== (m[2] >= 'a'))) return null;
  let step = m[3] === undefined ? 0 : Number(m[3]);
  if (!Number.isFinite(step)) return null;
  const from = letters ? m[1].charCodeAt(0) : Number(m[1]);
  const to = letters ? m[2].charCodeAt(0) : Number(m[2]);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null;
  if (step === 0) step = from <= to ? 1 : -1;
  if ((to - from) * step < 0) return null;
  const count = Math.floor(Math.abs(to - from) / Math.abs(step)) + 1;
  if (count > BRACE_EXPAND_CAP) return { overflow: true, list: [] };
  // 守門修正
  const d1 = letters ? '' : m[1].replace(/^-/, '');
  const d2 = letters ? '' : m[2].replace(/^-/, '');
  const pad = !letters && (/^0\d/.test(d1) || /^0\d/.test(d2)) ? Math.max(d1.length, d2.length) : 0;
  const list = [];
  for (let v = from; step > 0 ? v <= to : v >= to; v += step) {
    if (letters) list.push(String.fromCharCode(v));
    else if (pad && v >= 0) list.push(String(v).padStart(pad, '0'));
    else list.push(String(v));
  }
  return { overflow: false, list };
}
function braceInnerAlts(inner) {
  if (/\s/.test(inner)) return null;
  let depth = 0;
  let comma = false;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) comma = true;
  }
  if (comma) {
    const parts = [];
    let d = 0;
    let start = 0;
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (c === '{') d++;
      else if (c === '}') d = Math.max(0, d - 1);
      else if (c === ',' && d === 0) { parts.push(inner.slice(start, i)); start = i + 1; }
    }
    parts.push(inner.slice(start));
    return { overflow: false, list: parts };
  }
  return braceSequence(inner);
}
function findExpandableBrace(s) {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '{' || (i > 0 && s[i - 1] === '$')) continue;
    let d = 0;
    for (let j = i; j < s.length; j++) {
      if (s[j] === '{') d++;
      else if (s[j] === '}') {
        d--;
        if (d === 0) {
          const alts = braceInnerAlts(s.slice(i + 1, j));
          if (alts) return { start: i, end: j + 1, alts };
          break;
        }
      }
    }
  }
  return null;
}
function expandBashBraces(input) {
  const out = [];
  let overflow = false;
  const walk = (s) => {
    if (overflow || out.length > BRACE_EXPAND_CAP) { overflow = true; return; }
    const hit = findExpandableBrace(s);
    if (!hit) { out.push(s); if (out.length > BRACE_EXPAND_CAP) overflow = true; return; }
    if (hit.alts.overflow) { overflow = true; return; }
    for (const alt of hit.alts.list) {
      walk(s.slice(0, hit.start) + alt + s.slice(hit.end));
      if (overflow || out.length > BRACE_EXPAND_CAP) { overflow = true; return; }
    }
  };
  walk(String(input || ''));
  return { overflow, list: overflow ? out.slice(0, BRACE_EXPAND_CAP) : out };
}
function braceOverflowClosed(pat) {
  const exp = expandHomeVars(String(pat || ''));
  if (exp.split('/').includes('..')) return true;
  if (exp.includes('.' + 'claude')) return true;
  if (/^\/(?:home|root)(?:\/|$)/.test(exp)) return true;
  const home = process.env.HOME || '';
  if (home && (exp === home || exp.startsWith(`${home}/`) || exp.startsWith('~/'))) return true;
  return false;
}
// 守門修正
function braceOverflowPrefixDenies(pattern, homes) {
  const exp = expandHomeVars(String(pattern || ''));
  const braceAt = exp.indexOf('{');
  if (braceAt < 0) return true;
  if (exp.slice(braceAt).includes('/')) return true;
  const prefix = exp.slice(0, braceAt);
  let dir = prefix.endsWith('/') ? prefix.replace(/\/+$/, '') || '/' : path.posix.dirname(prefix);
  if (!dir || !path.isAbsolute(dir)) return true;
  const parts = dir.split('/').filter(Boolean);
  let cur = '/';
  for (const seg of parts) {
    cur = cur === '/' ? `/${seg}` : `${cur}/${seg}`;
    let st;
    try { st = fs.lstatSync(cur); } catch { return true; }
    if (st.isSymbolicLink() || !st.isDirectory()) return true;
  }
  const cfgDirs = protectedConfigDirs(homes);
  const related = (p) => p === '/' || p === '/home' || p === '/root'
    || homes.some((h) => p === h || h.startsWith(`${p}/`) || p.startsWith(`${h}/`))
    || cfgDirs.some((c) => p === c || c.startsWith(`${p}/`) || p.startsWith(`${c}/`));
  if (related(cur)) return true;
  let entries;
  try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return true; }
  if (entries.some((e) => e.isSymbolicLink())) return true;
  return false;
}
// Canonical Glob decision: expand leading home vars, resolve every leading non-glob segment (including `..` and
// symlinks via realOrLexical) to a canonical base `cur`, then decide whether `cur` itself or any path reachable by
// the remaining glob segments can hit a protected config directory.
function globReachesConfig(pattern, root, homes, payload = null, targetOpts = undefined) {
  const rawPattern = String(pattern || '');
  if (!rawPattern.includes('{')) return globReachesConfigOne(pattern, root, homes, payload, targetOpts);
  const expanded = expandBashBraces(rawPattern);
  if (expanded.overflow && (braceOverflowClosed(pattern) || braceOverflowPrefixDenies(pattern, homes))) return true;
  if (!(expanded.list.length === 1 && expanded.list[0] === String(pattern || ''))) {
    return expanded.list.some((p) => globReachesConfigOne(p, root, homes, payload, targetOpts));
  }
  return globReachesConfigOne(pattern, root, homes, payload, targetOpts);
}
function globReachesConfigOne(pattern, root, homes, payload = null, targetOpts = undefined) {
  globShellDots = payload?.tool_name !== 'Glob' && !cmdDotglob;
  let pat = expandHomeVars(pattern || '', targetOpts?.home || null);
  // A newline that is only leading or trailing whitespace (a quoted path can end
  // with one) is not a script body. Trim it, then judge the path. An interior
  // newline is still a multiline script body, not a filesystem glob.
  pat = pat.trim();
  if (!pat) return false;
  if (/[\n\r]/.test(pat)) return false;
  let cur = path.isAbsolute(pat) ? '/' : realOrLexical(root);
  if (isUnresolvedPath(cur)) return true;
  const segs = pat.split('/').filter((x) => x !== '' && x !== '.');
  let k = 0;
  while (k < segs.length && !HAS_GLOB.test(segs[k])) {
    cur = segs[k] === '..' ? path.dirname(cur) : realOrLexical(segs[k], cur);
    if (isUnresolvedPath(cur)) return true;
    k += 1;
  }
  const rest = segs.slice(k);
  const cfgDirs = protectedConfigDirs(homes);
  const descend = Boolean(targetOpts?.descend);
  const isCfgAncestor = (p) => {
    if (isUnresolvedPath(p)) return true;
    if (p === '/' || p === '/home' || p === '/root') return true;
    const prefix = `${p}/`;
    return cfgDirs.some((cfg) => cfg.startsWith(prefix));
  };
  const inProtected = (p) => {
    const hit = payload
      ? Boolean(targetDecision(p, payload, { ...targetOpts, homes, cfgDirs, resolved: true }))
      : Boolean(configRoot(p, homes, cfgDirs));
    if (hit) return true;
    // a1-config-prefix: a recursive/descend glob that resolves onto a home or config
    // ancestor still denies, even when the next literal segment does not exist.
    if (descend && (isCfgAncestor(p) || homes.some((h) => p === h))) return true;
    return false;
  };
  const matchLeaf = descend ? (p) => inProtected(p) || isCfgAncestor(p) : inProtected;
  if (configRoot(cur, homes, cfgDirs)) {
    if (inProtected(cur)) return true;
    if (!rest.includes('..')) return false;
  }
  if (!rest.length) return descend && isCfgAncestor(cur);
  if (rest.includes('..')) {
    let up = cur;
    for (const s of rest) if (s === '..') up = path.dirname(up);
    const upPrefix = up === '/' ? '/' : `${up}/`;
    if (cfgDirs.some((cfg) => cfg === up || cfg.startsWith(upPrefix) || up.startsWith(`${cfg}/`))) return true;
  }
  const curPrefix = cur === '/' ? '/' : `${cur}/`;
  for (const cfg of cfgDirs) {
    if (!cfg.startsWith(curPrefix)) continue;
    // The own seat config dir is readable; the entry walk below still denies credential-named matches and writes.
    if (!targetOpts?.write && ownSeatConfigRead(cfg, false, Boolean(targetOpts?.namesOnly))) continue;
    const rel = path.relative(cur, cfg).split('/').filter(Boolean);
    if (globPathCanReach(rest, rel, descend)) return true;
  }
  // Lexical comparison misses a wildcard entry whose symlink target lies in a config dir
  // (`<profiles>/*/*.json` -> ~/.claude/settings.json). Expand bounded directory entries and resolve each match.
  // Whitespace, quotes and backslashes are literal characters in the segment (globSegMatches);
  // skipping them let `<profiles>/* *.json` follow a symlink named `a b.json` into the config dir.
  if (rest.some((s) => s === '**' || HAS_GLOB.test(s))) {
    // For reads below a disjoint fixed prefix, a single directory's listing size alone says
    // nothing about config access, while total directories, visited entries, multi-directory
    // scanned entries, and wall-clock time stay strictly bounded and fail closed.
    const homeAnchored = walkAnchoredOnHomeOrConfig(cur, homes, cfgDirs);
    const disjoint = !homeAnchored && !cfgDirs.some((cfg) => cfg === cur || cfg.startsWith(curPrefix) || cur.startsWith(cfg + '/'));
    const ownRecordDirs = ['.autopilot', '.local/state/autopilot'].map((d) => realOrLexical(path.join(targetOpts?.home || process.env.HOME || require('node:os').homedir(), d)));
    const ownRecord = disjoint && !rest.includes('..') && ownRecordDirs.some((d) => cur === d || cur.startsWith(d + '/'));
    // A glob is not "maybe the config dir" just because it has `*`. The tight
    // write cap (fail closed past 256 matching names on the last glob segment,
    // or past 256 directory entries on an earlier wildcard segment) applies when
    // the literal pattern is anchored on a home, on /home or /root, or on the
    // config-dir name.
    // An absolute prefix disjoint from every protected config dir uses the
    // disjoint read limits: one directory's size is not a deny, and a symlink
    // into the config dir is still denied by the walk below.
    // 01MAKJRRJ4GY3V1K0XDS49SZ5S：從程式內文挑出來的萬用字元，「寫入」只是從程式外面的重導推的（見 withoutShellRedirects）。固定前綴
    // 和設定目錄無關時，走訪結果就是答案（連結照樣解開判），不因目錄項目多就擋。只限寫死的絕對路徑：
    // 樣板（{home}/…）解不開、萬用字元之後帶 claud 的，和命令直接寫入的運算元一樣仍用小上限。
    const textGlob = Boolean(targetOpts?.fromText) && disjoint && path.isAbsolute(pat) && !/[{}]/.test(pat) && !rest.some((x) => /claud/i.test(x)) && !rest.includes('**') && !rest.includes('..');
    const looseWrite = ownRecord || textGlob;
    const writeAnchored = Boolean(targetOpts?.write) && !looseWrite && (
      /claud/i.test(pat) ||
      /^\/(?:home|root)(?:\/|$)/.test(pat) ||
      homes.some((h) => pat === h || pat.startsWith(`${h}/`))
    );
    // a1-config-prefix: workspace reads (/fast, /tmp, repo) are not home-anchored, so a
    // large listing is walked under the hard readdir cap instead of being labelled a
    // config dir at 256 entries. Home/config walks keep the tight fail-closed caps.
    // 01MAKJRRJ4GY3V1K0XDS49SZ5S：唯讀查 `<家目錄>/*/bin` 或 `<家目錄>/*/bin/*`。沒開 dotglob 時 * 不展開
    // 點開頭的目錄，走訪結果就是答案（連結照樣解開判），所以不因家目錄項目多就擋；逾時仍擋。
    const homeToolDirs = !targetOpts?.write && Boolean(payload) && globShellDots && homes.some((h) => cur === h || cur === realOrLexical(h))
      && (rest.length === 2 || rest.length === 3) && rest[1] === 'bin' && !rest[0].startsWith('.') && !rest.includes('**') && !rest.includes('..');
    const workspaceRead = ((!targetOpts?.write || looseWrite) && !homeAnchored) || homeToolDirs;
    const bounded = Boolean(writeAnchored || (!workspaceRead && (!disjoint || rest.includes('**') || rest.includes('..'))));
    const budget = {
      bounded,
      descend,
      scanned: 0,
      maxScanned: bounded ? GLOB_EXPAND_MAX_ENTRIES : (workspaceRead ? GLOB_WORKSPACE_MAX_SCANNED : GLOB_DISJOINT_MAX_SCANNED),
      dirs: 0,
      maxDirs: bounded ? GLOB_EXPAND_MAX_ENTRIES : (workspaceRead ? GLOB_READDIR_HARD_CAP : GLOB_DISJOINT_MAX_DIRS),
      visited: 0,
      maxVisited: bounded ? GLOB_EXPAND_MAX_ENTRIES * 2 : GLOB_DISJOINT_MAX_VISITED,
      workspaceRead,
      homeToolDirs,
      deadline: targetOpts?.deadline ?? (Date.now() + GLOB_EXPAND_TIMEOUT_MS),
      seen: new Set(),
      // depth0-D (01M9SR0FB3BSVNRP8ZT2NPXARR): an unreadable dir the walk cannot prove misses a
      // config dir still fails closed; a dir provably unrelated may be treated as empty.
      unrelatedDir: makeUnrelatedDir(cfgDirs),
    };
    if (globWildReaches(cur, rest, 0, budget, inProtected, matchLeaf, Boolean(targetOpts?.namesOnly))) return true;
  }
  return false;
}
// Finite traversal bounds and a wall-clock deadline well under the 5s PreToolUse hook timeout.
// Past any bound the walk cannot prove the glob misses the config dir, so it fails closed.
const GLOB_EXPAND_MAX_ENTRIES = 256;
// A single readdir is capped even when only matching names are charged. Past this
// the walk cannot finish inside the hook budget, so it fails closed.
const GLOB_READDIR_HARD_CAP = 100000;
// Entries over ALL directories of one workspace read. `<tmp>/*/rev*/run*.sh` lists every child directory, and a temp
// root with 40000 of them passes 100000 in 0.2 s without touching a config dir (01MAKJRRJ4GY3V1K0XDS49SZ5S). The
// deadline bounds the time and still fails closed.
const GLOB_WORKSPACE_MAX_SCANNED = 1000000;
const GLOB_EXPAND_MAX_DEPTH = 8;
const GLOB_DISJOINT_MAX_DIRS = 256;
const GLOB_DISJOINT_MAX_VISITED = 8192;
const GLOB_DISJOINT_MAX_SCANNED = 65536;
const GLOB_EXPAND_TIMEOUT_MS = 1500;
// depth0-D (01M9SR0FB3BSVNRP8ZT2NPXARR): a readdir that fails with EACCES/EPERM used to fail the whole
// glob walk closed, so `cat /tmp/autopilot-dispatch-runs/*.manifest.json` (or a sibling run's private dir)
// was denied as "真正的 Claude 預設設定目錄" even though the path never touches a config dir. The hook and
// the judged bash command run as the same uid: a dir the hook cannot readdir also yields no expandable glob
// and no reachable symlink for the command, so an empty listing is protection-preserving — but only for a
// dir provably unrelated to every protected config dir. Ancestors of a config dir (/, /home, /root, any
// <cfg> prefix), config dirs themselves, and unresolved paths keep the fail-closed `null`.
function makeUnrelatedDir(cfgDirs) {
  return (dir) => {
    if (typeof dir !== 'string' || !dir || isUnresolvedPath(dir)) return false;
    if (dir === '/' || dir === '/home' || dir === '/root') return false;
    const prefix = dir.endsWith('/') ? dir : `${dir}/`;
    // astra g1 (01M9SR0FB3BSVNRP8ZT2NPXARR): dir === cfg with no trailing slash is missed by both
    // prefix comparisons (cfg.startsWith(prefix) needs cfg strictly under dir; dir.startsWith(cfg + '/')
    // needs dir strictly under cfg), so an unreadable config dir itself looked "unrelated" and its
    // EACCES became an empty listing instead of the fail-closed null. Compare equality explicitly.
    for (const cfg of cfgDirs) if (dir === cfg || cfg.startsWith(prefix) || dir.startsWith(cfg.endsWith('/') ? cfg : `${cfg}/`)) return false;
    return true;
  };
}
// astra g2 (01M9SR0FB3BSVNRP8ZT2NPXARR): readdirSync with withFileTypes can throw EACCES/EPERM from
// an entry's fallback lstat after enumeration succeeds. Such an entry failure must NOT become an
// empty listing (that discards the whole listing); only a scandir failure on the requested dir
// itself may. Node reports the failing path on the error: scandir failure carries e.path === dir,
// an entry failure carries a child path (or none at all, which stays fail closed).
function scandirFailureOn(dir, e) {
  return Boolean(e) && e.path === dir;
}
// An entry that disappears while its directory is listed (a process under /proc that ends) makes the listing with types
// throw for that entry alone. The names are then read and looked up one by one: an entry that is gone is left out, any
// other failure means the directory could not be judged (null).
function listEntryByEntry(dir, budget) {
  const ents = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if ((ents.length & 63) === 0 && Date.now() >= budget.deadline) return null;
      let st;
      try { st = fs.lstatSync(dir === '/' ? `/${name}` : `${dir}/${name}`); }
      catch (e) { if (e && ['ENOENT', 'ENOTDIR', 'ESRCH'].includes(e.code)) continue; return null; }
      ents.push({ name, isDirectory: () => st.isDirectory(), isSymbolicLink: () => st.isSymbolicLink(), isFile: () => st.isFile() });
    }
  } catch { return null; }
  return ents;
}
function readGlobEntries(dir, budget, matchSeg) {
  if (Date.now() >= budget.deadline) return null;
  if (budget.dirs >= budget.maxDirs) return null;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) {
    const gone = Boolean(e) && ['ENOENT', 'ENOTDIR', 'ESRCH'].includes(e.code);
    if (!scandirFailureOn(dir, e) && gone) {
      ents = listEntryByEntry(dir, budget);
      if (ents === null) return null;
    } else if (gone && e.code !== 'ESRCH') return [];
    // EACCES/EPERM below: empty only when the failure is a scandir failure on the requested dir
    // itself (e.path === dir) AND the dir provably cannot reach a config dir. An entry-level
    // metadata failure keeps the fail-closed null: the listing exists, only one entry is unreadable.
    // The empty listing still owes the post-read deadline check and the directory counter below
    // (astra g3): repeated unreadable dirs must not escape maxDirs, and a permission failure
    // completing after the deadline must not be accepted as empty.
    else if (e && (e.code === 'EACCES' || e.code === 'EPERM') && scandirFailureOn(dir, e) && budget.unrelatedDir && budget.unrelatedDir(dir)) ents = [];
    else return null;
  }
  if (Date.now() >= budget.deadline) return null;
  if (ents.length > GLOB_READDIR_HARD_CAP) return null;
  budget.dirs += 1;
  // Last glob segment: charge names that match that segment. Earlier wildcard
  // segments still charge every directory entry.
  let charge = ents.length;
  if (matchSeg) {
    charge = 0;
    for (let i = 0; i < ents.length; i++) if (globSegMatches(matchSeg, ents[i].name)) charge += 1;
  }
  budget.scanned += charge;
  if (budget.bounded ? budget.scanned > budget.maxScanned : (budget.dirs > 1 && budget.scanned > budget.maxScanned)) return null;
  return ents;
}
// Walk a purely literal tail beneath a plain (non-symlink) directory during a disjoint,
// non-descending read without charging plain entries against budget.visited; any symlink
// segment (e.g. /proc/<pid>/cwd or a planted leaf symlink) still counts against visited
// and resolves canonically through globWildReaches, and deadline/error bounds still fail closed.
function literalTailReaches(base, tail, depth, budget, inProtected, matchLeaf, namesOnlyLeaf = false) {
  if (Date.now() >= budget.deadline) return true;
  if (inProtected(base)) return true;
  if (depth + tail.length > GLOB_EXPAND_MAX_DEPTH) return true;
  let cur = base;
  for (let j = 0; j < tail.length; j++) {
    const seg = tail[j];
    const next = cur === '/' ? `/${seg}` : `${cur}/${seg}`;
    const isLast = j === tail.length - 1;
    let st = null;
    try { st = fs.lstatSync(next, { throwIfNoEntry: false }) || null; }
    catch (e) {
      if (e && e.code !== 'ENOENT' && e.code !== 'ENOTDIR' && e.code !== 'ESRCH') return true;
      st = null;
    }
    if (st && st.isSymbolicLink()) {
      // A names-only walk (non-recursive ls/stat, no -R) never opens a match: it prints the entry name and
      // its own metadata, so resolving where a final-segment link points is the content-level test and buys
      // nothing here. Skipping it is also what keeps `ls -l /proc/[0-9]*/cwd` inside GLOB_EXPAND_TIMEOUT_MS:
      // this host's /proc carries ~21k pid dirs, and lstat + readlink on each one is what pushed the walk
      // past the deadline, where a walk that cannot finish fails closed. An unresolvable link (loop, >40
      // hops) still fails closed on its own terms — the name is printed, but a later read through it is not.
      if (namesOnlyLeaf && isLast) return false;
      if (budget.visited >= budget.maxVisited) return true;
      return globWildReaches(cur, tail.slice(j), depth + j, budget, inProtected, matchLeaf, namesOnlyLeaf);
    }
    if (isLast ? (!namesOnlyLeaf && matchLeaf(next)) : inProtected(next)) return true;
    if (!st) {
      let lex = next;
      for (let k = j + 1; k < tail.length; k++) {
        lex = `${lex}/${tail[k]}`;
        if ((k === tail.length - 1) ? matchLeaf(lex) : inProtected(lex)) return true;
      }
      return false;
    }
    if (st.isFile() && !isLast) return false;
    cur = next;
  }
  return false;
}
function globWildReaches(cur, rest, depth, budget, inProtected, matchLeaf = inProtected, namesOnlyLeaf = false) {
  if (Date.now() >= budget.deadline) return true;
  if (isUnresolvedPath(cur)) return true;
  if (depth > GLOB_EXPAND_MAX_DEPTH) return true;
  if (budget.visited >= budget.maxVisited) return true;
  const mark = `${cur}\0${rest.join('\0')}`;
  if (budget.seen.has(mark)) return false;
  budget.seen.add(mark);
  // a1-config-prefix: a workspace listing of plain directories is not a config hit.
  // Charge visited for symlink hops so a symlink overflow still fails closed.
  let curIsLink = false;
  if (budget.workspaceRead) {
    try { curIsLink = fs.lstatSync(cur).isSymbolicLink(); } catch { curIsLink = false; }
  }
  if (!budget.workspaceRead || curIsLink) budget.visited += 1;
  // `find ~/*/bin`: the start is only listed for names, never descended into.
  if (budget.descend && !(budget.homeToolDirs && depth === 0) && inProtected(cur)) return true;
  if (!rest.length) return namesOnlyLeaf ? false : matchLeaf(cur);
  const seg = rest[0];
  const tail = rest.slice(1);
  if (seg === '..') return globWildReaches(path.dirname(cur), tail, depth, budget, inProtected, matchLeaf, namesOnlyLeaf);
  if (!HAS_GLOB.test(seg)) {
    const next = realOrLexical(seg, cur);
    // namesOnlyLeaf (01MA2PNGPK87CS0JBGD2CXVKJ3): a literal final segment must honour the names-only
    // exemption like the glob arms do; `ls -l`/`stat` on /proc/<pid>/cwd (a symlink) re-enters here and
    // must not fall back to the content-level matchLeaf.
    if (isUnresolvedPath(next) || (tail.length ? inProtected(next) : (!namesOnlyLeaf && matchLeaf(next)))) return true;
    if (!tail.length) return depth + 1 > GLOB_EXPAND_MAX_DEPTH;
    return globWildReaches(next, tail, depth + 1, budget, inProtected, matchLeaf, namesOnlyLeaf);
  }
  if (seg === '**') {
    if (globWildReaches(cur, tail, depth, budget, inProtected, matchLeaf, namesOnlyLeaf)) return true;
    const ents = readGlobEntries(cur, budget);
    if (ents === null) return true;
    for (let i = 0; i < ents.length; i++) {
      if ((i & 63) === 0 && Date.now() >= budget.deadline) return true;
      const ent = ents[i];
      if (!(ent.isDirectory() || ent.isSymbolicLink())) continue;
      if (Date.now() >= budget.deadline) return true;
      const next = realOrLexical(ent.name, cur);
      if (isUnresolvedPath(next) || inProtected(next)) return true;
      if (globWildReaches(next, rest, depth + 1, budget, inProtected, matchLeaf, namesOnlyLeaf)) return true;
    }
    return false;
  }
  const ents = readGlobEntries(cur, budget, tail.length === 0 ? seg : null);
  if (ents === null) return true;
  const literalTail = tail.length > 0 && tail.every((s) => s !== '..' && !HAS_GLOB.test(s));
  const fastPlainDir = !budget.bounded && !budget.descend && literalTail;
  const fastPlainLeaf = !budget.bounded && !budget.descend && !tail.length;
  for (let i = 0; i < ents.length; i++) {
    if ((i & 63) === 0 && Date.now() >= budget.deadline) return true;
    const ent = ents[i];
    if (!globSegMatches(seg, ent.name)) continue;
    if (Date.now() >= budget.deadline) return true;
    const isSymlink = typeof ent.isSymbolicLink === 'function' && ent.isSymbolicLink();
    const isRegFile = !isSymlink && typeof ent.isFile === 'function' && ent.isFile();
    const isPlainDir = !isSymlink && typeof ent.isDirectory === 'function' && ent.isDirectory();
    if (tail.length && tail[0] !== '..' && isRegFile) continue;
    if (fastPlainDir && isPlainDir) {
      const next = cur === '/' ? `/${ent.name}` : `${cur}/${ent.name}`;
      if (literalTailReaches(next, tail, depth + 1, budget, inProtected, matchLeaf, namesOnlyLeaf)) return true;
      continue;
    }
    if (fastPlainLeaf && (isRegFile || isPlainDir)) {
      const next = cur === '/' ? `/${ent.name}` : `${cur}/${ent.name}`;
      // namesOnlyLeaf (01MA2PNGPK87CS0JBGD2CXVKJ3): a non-recursive ls/stat names the match; a final-segment
      // resolution into a protected home leaks no content, so it is not a hit. Unresolved links never take this
      // fast path (only reg files and plain dirs do) and still fail closed below.
      if ((!namesOnlyLeaf && matchLeaf(next)) || depth + 1 > GLOB_EXPAND_MAX_DEPTH) return true;
      continue;
    }
    if (budget.workspaceRead && isSymlink) budget.visited += 1;
    if (budget.visited >= budget.maxVisited) return true;
    const next = isRegFile ? (cur === '/' ? `/${ent.name}` : `${cur}/${ent.name}`) : realOrLexical(ent.name, cur);
    if (isUnresolvedPath(next) || (tail.length ? inProtected(next) : matchLeaf(next))) return true;
    if (!tail.length) {
      budget.visited += 1;
      if (depth + 1 > GLOB_EXPAND_MAX_DEPTH) return true;
      continue;
    }
    if (globWildReaches(next, tail, depth + 1, budget, inProtected, matchLeaf, namesOnlyLeaf)) return true;
  }
  return false;
}
function resolveHomeOverride(rawVal, cwd) {
  if (typeof rawVal !== 'string' || !rawVal) return null;
  if (/[$`]/.test(rawVal) || HAS_GLOB.test(rawVal)) return null;
  const val = rawVal.startsWith('~') ? expandHomeVars(rawVal) : rawVal;
  if (!path.isAbsolute(val)) return null;
  const resolved = realOrLexical(val, cwd);
  return isUnresolvedPath(resolved) ? null : resolved;
}
function unwrapCommand(ws, depth = 0) {
  let i = 0;
  let homeOverride = null;
  const recordAssign = (tok) => {
    const eq = tok.indexOf('=');
    if (tok.slice(0, eq) === 'HOME') homeOverride = tok.slice(eq + 1);
  };
  while (i < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) recordAssign(ws[i++]);
  let cmd = path.basename(ws[i] || '');
  while (['env','timeout','nice','nohup','command','xargs','sudo'].includes(cmd)) {
    const wrapper = cmd; i++;
    if (wrapper === 'env') {
      while (i < ws.length && ws[i].startsWith('-')) {
        const opt = ws[i++];
        if (opt === '--') break;
        if (opt === '-i' || opt === '--ignore-environment' || opt === '-') homeOverride = null;
        else if (opt === '-u' || opt === '--unset') { if (ws[i] === 'HOME') homeOverride = null; i++; }
        else if (opt.startsWith('--unset=')) { if (opt.slice(8) === 'HOME') homeOverride = null; }
        else if (opt.startsWith('-u') && opt.length > 2) { if (opt.slice(2) === 'HOME') homeOverride = null; }
        else if (opt === '-C' || opt === '--chdir') i++;
      }
      while (i < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) recordAssign(ws[i++]);
    } else if (wrapper === 'timeout') {
      while (i < ws.length && ws[i].startsWith('-')) { const opt = ws[i++]; if (['-k','--kill-after','-s','--signal','--foreground'].includes(opt) && ws[i]) i++; }
      if (ws[i]) i++;
    } else if (wrapper === 'nice') {
      if (ws[i] === '-n' || ws[i] === '--adjustment') i += 2;
      else if (ws[i]?.startsWith('-')) i++;
    } else if (wrapper === 'xargs') {
      while (i < ws.length && ws[i].startsWith('-')) { const opt = ws[i++]; if (['-a','-E','-I','-L','-n','-P','-s','-d'].includes(opt) && ws[i]) i++; }
    } else if (wrapper === 'sudo') {
      homeOverride = null;
      while (i < ws.length && ws[i].startsWith('-')) { const opt = ws[i++]; if ((opt === '-u' || opt === '--user') && ws[i]) i++; }
    }
    while (i < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) recordAssign(ws[i++]);
    cmd = path.basename(ws[i] || '');
  }
  return { cmd, args: ws.slice(i + 1), raw: ws[i], depth, commandIndex: i, homeOverride };
}
const HOME_EXPR_RE = /\b(?:process\.env\.HOME|homedir\s*\(\s*\)|os\.environ(?:\.get)?\s*[\[(]\s*['"]HOME['"]|Path\.home\s*\(\s*\)|expanduser\s*\(\s*['"]~['"]\s*\)|ENV\s*\[\s*['"]HOME['"]\s*\])/;
const HOME_JOIN_RE = /(?:(?:os\.path\.join|path\.join)\s*\([^)\n]*(?:HOME|homedir\s*\(\s*\)|expanduser\s*\(\s*['"]~['"]\s*\)|Path\.home\s*\(\s*\))[^)\n]*,\s*|Path\.home\s*\(\s*\)\s*\/\s*)(['"])([^'"\n\r]{1,256})\1/g;
// A token that is only a complete block comment. A comment ends at the first `*/`, and a `*`
// inside the body (`/** text * more */`) is still part of the comment. The `$` keeps a path that
// merely starts with `/*` (`/**/.claude/settings.json`, `/*/*/.claude/settings.json`) a path.
function isPureBlockComment(token) { return /^\/\*+(?:[^*]|\*(?!\/))*\*+\/$/.test(token); }
// `/**` pulled out of `/**\n * write note\n */` is the comment opener, not a glob. The token is
// only slashes and stars, and the source from that point is a complete comment. An absolute glob
// whose token continues past the opener is not skipped.
function isBlockCommentFragment(text, index, token) {
  return /^\/\*+$/.test(token) && /^\/\*+(?:[^*]|\*(?!\/))*\*+\//.test(String(text).slice(index));
}
// A `#` that starts a word is a comment through end of line. Its paths are not reads.
function maskShellComments(text) {
  const src = String(text);
  let out = '';
  let quote = '';
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (escaped) { out += c; escaped = false; continue; }
    if (c === '\\' && quote !== "'") { out += c; escaped = true; continue; }
    if (quote) { out += c; if (c === quote) quote = ''; continue; }
    if (c === "'" || c === '"') { quote = c; out += c; continue; }
    if (c === '#' && (out.length === 0 || /[\s;|&(]/.test(out[out.length - 1]))) {
      while (i < src.length && src[i] !== '\n') i++;
      if (i < src.length) out += '\n';
      continue;
    }
    out += c;
  }
  return out;
}
const JS_REGEX_PREFIX_KW = new Set(['return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await', 'in', 'instanceof', 'of', 'new', 'else', 'do']);
const JS_STMT_COND_KW = new Set(['if', 'while', 'for', 'with']);
// Mask JavaScript // and /* ... */ comments (plus leading #! shebang) while preserving strings,
// template literals, and regex literals so `/[/*]/` or unterminated `/*` can never hide code.
// Known limitation: regex-vs-division disambiguation is heuristic (not a full JS parser), so edge-case `/` tokens may be misclassified.
function maskJsComments(text) {
  const src = String(text);
  let out = '';
  let i = 0;
  // JS line terminators: LF, CR, U+2028, U+2029. Ending a // comment only at LF would let `// x<CR>code` hide live code.
  const isLineTerm = (ch) => ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
  if (src.startsWith('#!')) {
    while (i < src.length && !isLineTerm(src[i])) i += 1;
  }
  let canStartRegex = true;
  let lastWord = '';
  let inTemplate = false;
  const parenStack = [];
  const templateStack = [];
  while (i < src.length) {
    if (inTemplate) {
      const c = src[i];
      if (c === '\\' && i + 1 < src.length) { out += c + src[i + 1]; i += 2; continue; }
      if (c === '`') { out += c; i += 1; inTemplate = false; canStartRegex = false; lastWord = ''; continue; }
      if (c === '$' && src[i + 1] === '{') { out += '${'; i += 2; templateStack.push(0); inTemplate = false; canStartRegex = true; lastWord = ''; continue; }
      out += c; i += 1; continue;
    }
    const c = src[i];
    if (/\s/.test(c)) { out += c; i += 1; continue; }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && !isLineTerm(src[i])) i += 1;
      out += ' ';
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) { out += '/*'; i += 2; canStartRegex = true; lastWord = ''; continue; }
      out += src.slice(i, end + 2).includes('\n') ? '\n' : ' ';
      i = end + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const q = c;
      out += c; i += 1;
      while (i < src.length) {
        const ch = src[i];
        if (ch === '\\' && i + 1 < src.length) { out += ch + src[i + 1]; i += 2; continue; }
        out += ch; i += 1;
        if (ch === q || ch === '\n') break;
      }
      canStartRegex = false; lastWord = ''; continue;
    }
    if (c === '`') { out += c; i += 1; inTemplate = true; continue; }
    if (c === '/' && canStartRegex) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < src.length) {
        const ch = src[j];
        if (ch === '\\') { if (j + 1 >= src.length || src[j + 1] === '\n' || src[j + 1] === '\r') break; j += 2; continue; }
        if (ch === '\n' || ch === '\r') break;
        if (ch === '[') { inClass = true; j += 1; continue; }
        if (ch === ']' && inClass) { inClass = false; j += 1; continue; }
        if (ch === '/' && !inClass) { closed = true; j += 1; break; }
        j += 1;
      }
      if (closed) {
        while (j < src.length && /[a-z]/i.test(src[j])) j += 1;
        out += src.slice(i, j);
        i = j; canStartRegex = false; lastWord = ''; continue;
      }
      out += c; i += 1; canStartRegex = true; lastWord = ''; continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j += 1;
      const w = src.slice(i, j);
      out += w; i = j;
      canStartRegex = JS_REGEX_PREFIX_KW.has(w);
      lastWord = w;
      continue;
    }
    if (/[0-9]/.test(c)) { out += c; i += 1; canStartRegex = false; lastWord = ''; continue; }
    if (c === '(') { parenStack.push(JS_STMT_COND_KW.has(lastWord)); out += c; i += 1; canStartRegex = true; lastWord = ''; continue; }
    if (c === ')') { const wasCond = parenStack.length ? parenStack.pop() : false; out += c; i += 1; canStartRegex = wasCond; lastWord = ''; continue; }
    if (c === '{') { if (templateStack.length) templateStack[templateStack.length - 1] += 1; out += c; i += 1; canStartRegex = true; lastWord = ''; continue; }
    if (c === '}') {
      if (templateStack.length) {
        if (templateStack[templateStack.length - 1] === 0) { templateStack.pop(); out += c; i += 1; inTemplate = true; continue; }
        templateStack[templateStack.length - 1] -= 1;
      }
      out += c; i += 1; canStartRegex = true; lastWord = ''; continue;
    }
    if (c === ']') { out += c; i += 1; canStartRegex = false; lastWord = ''; continue; }
    if ((c === '+' && src[i + 1] === '+') || (c === '-' && src[i + 1] === '-')) {
      out += c + src[i + 1]; i += 2; canStartRegex = false; lastWord = ''; continue;
    }
    out += c; i += 1; canStartRegex = c !== '.'; lastWord = '';
  }
  return out;
}
function extractPathCandidates(text, { jsComments = false, masked = false } = {}) {
  const out = new Set();
  if (!masked) text = jsComments ? maskJsComments(text) : maskShellComments(text);
  const hasHomeExpr = HOME_EXPR_RE.test(text);
  const qre = /'([^'\n\r]{1,512})'|"([^"\n\r]{1,512})"|`([^`\n\r]{1,512})`/g;
  let m;
  while ((m = qre.exec(text)) !== null) {
    const s = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!s) continue;
    if (!/\s/.test(s)) {
      out.add(s);
      if (hasHomeExpr && s.startsWith('/')) out.add(`~${s}`);
    }
    for (const tok of s.split(/[\s,;|&)<>]+/)) {
      if (tok && (tok.includes('/') || tok.startsWith('~') || tok.includes('$HOME') || tok.includes('${HOME}'))) out.add(tok);
    }
  }
  if (hasHomeExpr) {
    HOME_JOIN_RE.lastIndex = 0;
    while ((m = HOME_JOIN_RE.exec(text)) !== null) {
      const seg = m[2].replace(/^\/+/, '');
      if (seg) out.add(`~/${seg}`);
    }
  }
  const ure = /(?:~[A-Za-z0-9_-]*|\$\{HOME\}|\$HOME(?![A-Za-z0-9_])|\.{1,2}|[A-Za-z0-9._+-]*)\/[^\s'"\`;|&()<>\\,]+|~[A-Za-z0-9_-]*|\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g;
  while ((m = ure.exec(text)) !== null) {
    const s = m[0];
    if (s && s !== '//' && !isPureBlockComment(s) && !isBlockCommentFragment(text, m.index, s)) {
      for (const v of peelShellParamVariants(s)) if (v) out.add(v);
    }
  }
  return [...out].flatMap((s) => peelShellParamVariants(s)).filter(Boolean);
}
// Interpreter bodies and stdin scripts name the path inside text. Only a text that also looks like a write is judged (low false positives).
// Every candidate path is decided canonically (same realpath/normalize and glob rules as direct tool calls).
// 01MAKJRRJ4GY3V1K0XDS49SZ5S：拿掉程式外面的一般重導（2>&1、>/dev/null、> out.txt），剩下的字給 WRITE_HINT 判。
// 引號裡的字和 heredoc 內文一字不動。看不懂的引號、註解、heredoc 記號回 null，呼叫端當成有寫入。
function withoutShellRedirects(src) {
  let out = '';
  const bodies = [];
  for (let i = 0; i < src.length;) {
    const rest = src.slice(i);
    const c = src[i];
    if (c === '\n' && bodies.length) {
      const { tabs, delim } = bodies.shift();
      let end = i + 1;
      for (;;) {
        const nl = src.indexOf('\n', end);
        const line = src.slice(end, nl < 0 ? src.length : nl);
        end = nl < 0 ? src.length : nl;
        if (nl < 0 || (tabs ? line.replace(/^\t+/, '') : line) === delim) break;
        end += 1;
      }
      out += src.slice(i, end); i = end; continue;
    }
    if (c === '`' || (c === '$' && /^\$['"]/.test(rest)) || (c === '#' && (!i || /[\s;|&(){}]/.test(src[i - 1])))) return null;
    if (c === '\\') { out += src.slice(i, i + 2); i += 2; continue; }
    if (c === "'" || c === '"') {
      const q = (c === "'" ? /^'[^']*'/ : /^"(?:[^"\\`$]|\\[\s\S]|\$(?!\())*"/).exec(rest);
      if (!q) return null;
      out += q[0]; i += q[0].length; continue;
    }
    if (rest.startsWith('<<') && !rest.startsWith('<<<')) {
      const h = /^<<(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))(?=[\s;|&)<>]|$)/.exec(rest);
      if (!h) return null;
      bodies.push({ tabs: h[1] === '-', delim: h[2] || h[3] || h[4] });
      out += h[0]; i += h[0].length; continue;
    }
    const red = /^(?:>&\d(?=[\s;|&)]|$)|&?>>?[ \t]*[A-Za-z0-9_.\/][A-Za-z0-9_.\/-]*(?=[\s;|&)]|$))/.exec(rest);
    if (red) { out += ' '; i += red[0].length; continue; }
    out += rest.startsWith('<<<') ? '<<<' : c; i += rest.startsWith('<<<') ? 3 : 1;
  }
  return out;
}
// outerText：text 是整段 shell 命令，要跑的內文都看得到。只有這種、而且拿掉外面的重導後沒有寫入字樣，才放寬萬用字元的上限。
function textWriteDecision(text, payload, { home = null, jsComments = false, reads = false, outerText = false } = {}) {
  if (typeof text !== 'string') return null;
  const body = jsComments ? maskJsComments(text) : text;
  if (!reads && !WRITE_HINT.test(body)) return null;
  const cwd = payload.cwd || process.cwd();
  const homes = protectedHomes();
  const program = outerText && !reads ? withoutShellRedirects(text) : null;
  const fromText = program !== null && !WRITE_HINT.test(program);
  for (const cand of extractPathCandidates(body, { jsComments: false, masked: jsComments })) {
    if (opaqueAdjacentProtected(cand)) return cand;
    if (HAS_GLOB.test(cand)) {
      if (isPureBlockComment(cand)) continue;
      const exp = expandHomeVars(cand, home);
      const anchored = exp !== cand || cand.includes('..') || /claud/i.test(cand)
        || homes.some((h) => exp === h || exp.startsWith(`${h}/`))
        || /^\/(?:home|root)(?:\/|$)/.test(exp)
        || homes.includes(realOrLexical(cwd));
      if (anchored && globReachesConfig(cand, cwd, homes, payload, { write: !reads, hooksRead: false, home, fromText })) return expand(cand, cwd, home);
      continue;
    }
    const t = targetDecision(cand, payload, { write: !reads, hooksRead: false, home });
    if (t) return t;
  }
  return null;
}
// A here-string or a pipe can hand a program to bash/sh/python/node. Literal text is judged as that program.
// Text that is not literal is judged only when this same line also names a protected path.
function shellOpaque(src) {
  let q = '';
  const s = String(src || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && q !== "'") { i++; continue; }
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === "'") { q = "'"; continue; }
    if (c === '"') { q = q === '"' ? '' : '"'; continue; }
    if (!q && (c === '$' || c === '`')) return true;
    if (q === '"' && (c === '$' || c === '`')) return true;
  }
  return false;
}
function fedLiteral(segment, previous, prevSep) {
  const hs = /(^|[\s;|&])<<<\s*(\S[\s\S]*)$/.exec(segment);
  if (hs) {
    const raw = hs[2].trim();
    const quoted = (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) || (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2);
    return { opaque: shellOpaque(raw), body: quoted ? raw.slice(1, -1) : raw, line: segment, here: true };
  }
  if (prevSep !== '|' || !previous) return null;
  const line = `${previous} | ${segment}`;
  if (shellOpaque(previous)) return { opaque: true, body: '', line, here: false };
  const ws = words(previous);
  const name = path.basename(ws[0] || '');
  if (name === 'echo') {
    let i = 1;
    while (ws[i] && /^-[A-Za-z]+$/.test(ws[i])) i++;
    return { opaque: false, body: ws.slice(i).join(' '), line, here: false };
  }
  if (name === 'printf') return { opaque: false, body: ws.slice(2).join(' '), line, here: false };
  return { opaque: true, body: '', line, here: false };
}
function programFromStdin(cmd, args) {
  const cut = args.findIndex((a) => a === '<<<' || String(a).startsWith('<<<'));
  return consumesStdin(cmd, cut >= 0 ? args.slice(0, cut) : args);
}
// Binary-content exemption for the script-body scan in readBounded. The scan reads the first
// 256 KB as UTF-8 text; a system ELF or a real image whose bytes merely contain the config-dir
// spelling is not script text. Skip (return null, like a missing file) only when every condition
// holds; any miss, or any stat failure, falls through to the normal scan.
const SYSTEM_BIN_ROOTS = ['/usr/bin', '/usr/sbin', '/usr/lib', '/usr/libexec'];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const IMAGE_ZERO_WINDOW = 4096;
function binaryContentSkip(file, buf, n) {
  // Real image: full PNG or JPEG magic plus a zero byte in the first 4096 bytes. Content only,
  // never the extension; a text file named .png has no magic and is scanned as usual.
  if (n >= PNG_MAGIC.length && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    return buf.subarray(0, Math.min(IMAGE_ZERO_WINDOW, n)).includes(0);
  }
  if (n >= JPEG_MAGIC.length && buf.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)) {
    return buf.subarray(0, Math.min(IMAGE_ZERO_WINDOW, n)).includes(0);
  }
  if (n < 4 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) return false;
  // System ELF: resolved path under a system bin/lib root, regular file, owner uid 0, and
  // group/other not writable. The ELF magic alone proves nothing; all conditions must hold.
  let resolved;
  try { resolved = realOrLexical(file); } catch { return false; }
  if (isUnresolvedPath(resolved) || !SYSTEM_BIN_ROOTS.some((r) => resolved.startsWith(r + path.sep))) return false;
  let st;
  try { st = fs.statSync(resolved); } catch { return false; }
  return st.isFile() && st.uid === 0 && !(st.mode & 0o022);
}
function isSqliteData(buf, n) {
  if (n < 100 || !buf.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) return false;
  const pageSize = buf.readUInt16BE(16);
  return (pageSize === 1 || (pageSize >= 512 && pageSize <= 32768 && (pageSize & (pageSize - 1)) === 0)) &&
    (buf[18] === 1 || buf[18] === 2) && (buf[19] === 1 || buf[19] === 2) &&
    buf[21] === 64 && buf[22] === 32 && buf[23] === 32;
}
let bodiesRead = new Set(); // by the current handle()
function readBounded(file, { dataArg = false } = {}) {
  bodiesRead.add(file);
  try {
    if (!fs.statSync(file).isFile()) return null;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(SCRIPT_SCAN_BYTES);
      const n = fs.readSync(fd, buf, 0, SCRIPT_SCAN_BYTES, 0);
      if (binaryContentSkip(file, buf, n)) return null;
      if (dataArg && isSqliteData(buf, n)) return null;
      return buf.toString('utf8', 0, n);
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}
// Fleet-Task 01MA4NE690VCZ1JR0YAKQ6YHEA (做法 B). The ONE relaxation of the executed-program body scan:
// the program that runs must be a root-owned, non-writable helper under the sbin root. `sudo -n <path>`
// is the shape that gets here — unwrapCommand strips sudo's flags, so scriptPath is the first executable
// after sudo. All conditions hold on the realpath-resolved path (a symlink in a writable dir pointing at
// a qualified helper resolves INTO the sbin root and qualifies; the reverse does not):
//   (i)   under the sbin root (default /usr/local/sbin; AUTOPILOT_CLAUDE_HOME_SBIN_ROOT overrides it),
//   (ii)  the file AND its containing directory are owned by uid 0. AUTOPILOT_CLAUDE_HOME_ROOT_UID
//         overrides the DEMANDED uid and is a TEST injection only (a test cannot chown to 0): it lets a
//         fixture owned by the judging user stand in for a root-owned one. It never changes what the
//         production rule demands, which is uid 0 whatever process.getuid() returns.
//   (iii) neither the file nor its containing directory is group/other-writable, and the file is not
//         owner-writable when it belongs to the judging user (in production the demanded uid is 0 and
//         the judging user is not root, so the owner-write bit never binds; it binds only in the
//         test-injection shape where the judged uid IS this user).
// Any condition failing, or any stat failing, returns false: the content scan runs as usual (fail closed).
// Only the BODY scan is skipped — the command line itself is judged above and below exactly as before,
// so a line that reads the config dir directly still denies.
function rootSbinHelperSkip(scriptPath, cwd) {
  if (!scriptPath || isUnresolvedPath(scriptPath)) return false;
  const rootRaw = (process.env.AUTOPILOT_CLAUDE_HOME_SBIN_ROOT || '/usr/local/sbin').trim();
  if (!rootRaw || !path.isAbsolute(rootRaw)) return false;
  const root = path.resolve(rootRaw);
  if (!root || root === path.sep) return false;
  let resolved;
  try { resolved = realOrLexical(scriptPath, cwd); } catch { return false; }
  if (isUnresolvedPath(resolved)) return false;
  if (resolved === root || !resolved.startsWith(root + path.sep)) return false;
  let uid;
  const uidEnv = (process.env.AUTOPILOT_CLAUDE_HOME_ROOT_UID || '').trim();
  if (uidEnv) { if (!/^\d+$/.test(uidEnv)) return false; uid = Number(uidEnv); }
  // Production default: the demanded owner is uid 0, NOT the uid this hook process runs as. A hook that
  // happens to run as root demanded its own uid and so let a root-owned helper through, but one that runs
  // as a normal user demanded that user's uid and denied every real root helper — the condition existed to
  // be met, not to track the judge.
  else { uid = 0; }
  // (iii) part 1: the file's containing directory and every ancestor up to (but excluding) the sbin
  // root must be non-writable for group/other. A user-writable directory anywhere on that chain is a
  // smuggling channel: the user could replace the helper or drop one in beside it.
  let anc = path.dirname(resolved);
  while (true) {
    let st;
    try { st = fs.statSync(anc); } catch { return false; }
    if (!st.isDirectory()) return false;
    if (st.mode & 0o022) return false;
    if (anc === root) break;
    if (!anc.startsWith(root + path.sep)) return false;
    anc = path.dirname(anc);
  }
  let fst;
  try { fst = fs.statSync(resolved); } catch { return false; }
  if (!fst.isFile()) return false;
  if (fst.uid !== uid) return false;
  if (fst.mode & 0o022) return false;
  // (iii) part 2: not writable by the judging user. When the file belongs to this user (the
  // test-injection shape, where the judged uid IS this user), the OWNER-write bit 0o200 disqualifies
  // it — group/other write bits are already excluded by 0o022 above. A production root-owned helper
  // (uid 0) never reaches this branch for a non-root user: the uid check above already required uid 0.
  let me = null;
  try { me = process.getuid(); } catch { me = null; }
  if (me !== null && fst.uid === me && (fst.mode & 0o200)) return false;
  let dst;
  try { dst = fs.statSync(path.dirname(resolved)); } catch { return false; }
  if (!dst.isDirectory()) return false;
  if (dst.uid !== uid) return false;
  return true;
}
function firstOperand(args) { for (const a of args) if (!a.startsWith('-')) return a; return null; }
// Syntax-only form: one exact check flag first, then one filename operand, and nothing else.
function syntaxCheckOnly(cmd, args) {
  const flag = SHELLS.has(cmd) ? args[0] === '-n' : cmd === 'node' && (args[0] === '--check' || args[0] === '-c');
  return args.length === 2 && flag && typeof args[1] === 'string' && !/^[-+]/.test(args[1]);
}
// The script file a command runs, or null (also for -c / -e bodies).
function scriptOperand(cmd, raw, args) {
  if (syntaxCheckOnly(cmd, args)) return null;
  if (cmd === 'source' || cmd === '.') return args[0] || null;
  if (SHELLS.has(cmd)) return args.some((a) => /^-[A-Za-z]*c/.test(a) || a === '--command') ? null : firstOperand(args);
  if (INTERPRETERS.has(cmd)) return args.some((a) => /^-[A-Za-z]*[ceEm]$/.test(a)) ? null : firstOperand(args);
  if (typeof raw === 'string' && raw.includes('/')) return raw;
  return null;
}
function consumesStdin(cmd, args) {
  if (cmd === 'ssh') return true;
  // Only a `-` / `-s` BEFORE the first operand reads the script from stdin; after a script path it is that script's own argument.
  const beforeOperand = []; for (const a of args) { if (a === '-' || a.startsWith('-')) beforeOperand.push(a); else break; }
  if (SHELLS.has(cmd)) return !args.some((a) => /^-[A-Za-z]*c/.test(a) || a === '--command') && (beforeOperand.includes('-s') || !firstOperand(args));
  if (INTERPRETERS.has(cmd)) return !firstOperand(args) || beforeOperand.includes('-');
  return false;
}
// The stdin script of one segment inside a file: its here-doc body, else the previous segment (the producer of a pipe).
function stdinBodyText(command, segment, previous) {
  const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(segment);
  if (!m) return `${previous || ''} | ${segment}`;
  const at = command.indexOf(segment);
  if (at < 0) return segment;
  const body = [];
  for (const l of command.slice(at + segment.length).split('\n').slice(1)) { if (l.trim() === m[2]) break; body.push(l); }
  return `${segment}\n${body.join('\n')}`;
}
// readhole1b: 同一條命令先用 heredoc 寫出一個檔、之後的段落以直譯器執行它
// （cat > p.py <<'EOF' … EOF … python3 p.py）。PreToolUse 判斷時該檔還不存在。
// readhole2: 逐行找 heredoc 開頭，不限于第一行（cd … && cat > p.py <<'EOF' 或前面先有
// 別的命令行都算）。
// readhole3: 回傳每個寫到該路徑的 heredoc 內文（> 與 >>、不論先後），沒有則空陣列。
// readhole4: 同一行可以有兩個以上 heredoc 開頭（cat > p.py <<'A'; cat > p.py <<'B'），
// 依序讀出每一段內文、全部讀完才往下一行；讀不到收尾就讀到結尾，照判。這一行只要有
// 任何一個寫入目標（> >> >| 1> &> 與 tee／tee -a 後面的檔名）等於被執行的腳本，就把
// 該行每一段內文全部放進結果，不去配對哪段屬於哪個目標。收尾字照 shell 規則：
// <<- 的收尾字前可有 tab，<< 的收尾字要整行相同。
// 一行裡的全部 heredoc 開頭，依序：<< 與 <<-。收尾字讀一個 shell 詞（readDelimWord）：
// 可混合引號、反斜線與一般字元，到空白或 ; & | < > ( ) 為止，去掉引號與反斜線後當收尾字
// （<<'EOF'、<<"\EOF"、<<\EOF 的收尾字都是 EOF）。收尾字詞裡引號開一段：段內空白與
// ; | & < > ( ) 都屬於收尾字，同種引號出現才關（<<'END MARK' 的收尾字是 END MARK）；整行
// 讀完引號還沒關，退回舊讀法（空白或那些字元就停、引號當字面字元）。引號裡的 << 是文字
// 不是運算子；<<< 是 here-string，不算。純數字收尾字在 $(( 或 (( 裡是左移，不算；算術
// 狀態只在引號外更新（引號裡未閉合的 $(( 是文字），ignoreQuotes 沒有引號狀態、照舊會數。
// ignoreQuotes：同一行不看引號再數一次，引號字元當一般字元——heredocWriteBody 用兩種數法
// 對比，判斷這一行是不是看不準；兩種數法共用同一個收尾字讀法。
// readhole7：原始文字非空、去掉引號與反斜線後是空字串（<<'' 或 <<""）仍是合法開頭——
// shell 規則是空字串也是收尾字，遇到第一個空行就結束；完全沒有收尾字的照舊略過。
function lineHeredocOpeners(line, ignoreQuotes = false) {
  const openers = [];
  let quote = '';
  let arith = 0;
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (quote) { if (c === quote) quote = ''; i += 1; continue; }
    if (c === '$' && line[i + 1] === '(' && line[i + 2] === '(') { arith += 1; i += 3; continue; }
    if (c === '(' && line[i + 1] === '(') { arith += 1; i += 2; continue; }
    if (c === ')' && arith > 0 && line[i + 1] === ')') { arith -= 1; i += 2; continue; }
    if (c === '\\') { i += 2; continue; }
    if (!ignoreQuotes && (c === "'" || c === '"')) { quote = c; i += 1; continue; }
    if (c !== '<' || line[i + 1] !== '<') { i += 1; continue; }
    if (line[i + 2] === '<') { i += 3; continue; }
    let j = i + 2;
    const stripTabs = line[j] === '-';
    if (stripTabs) j += 1;
    while (line[j] === ' ' || line[j] === '\t') j += 1;
    const word = readDelimWord(line, j);
    const raw = word.raw;
    j = word.j;
    if (!raw) { i += 1; continue; }
    const delim = raw.replace(/['"\\]/g, '');
    // readhole7: 原始文字非空、去掉引號與反斜線後是空字串（<<'' 或 <<"")仍是合法開頭——
    // 收尾字是空字串，heredoc 遇到第一個空行就結束，照記（空收尾字由空字串收尾判定）。
    // 完全沒有收尾字的（<< 後直接行尾或運算子）已在上方的 !raw 略過。
    if (arith > 0 && /^[0-9]+$/.test(delim)) { i = j; continue; }
    openers.push({ delim, stripTabs });
    i = j;
  }
  return openers;
}
// readhole6 F1：收尾字詞的讀法帶引號狀態。引號內的空白與 ; | & < > ( ) 屬於收尾字，同種
// 引號出現才關；整行讀完引號還沒關，退回舊讀法（空白或那些字元就停、引號當字面字元）。
function readDelimWord(line, j) {
  const start = j;
  let raw = '';
  let q = '';
  while (j < line.length) {
    const d = line[j];
    if (q) { if (d === q) q = ''; raw += d; j += 1; continue; }
    if (d === '\\') { raw += d; j += 1; if (j < line.length) { raw += line[j]; j += 1; } continue; }
    if (d === "'" || d === '"') { q = d; raw += d; j += 1; continue; }
    if (/\s/.test(d) || ';|&<>()'.includes(d)) break;
    raw += d;
    j += 1;
  }
  if (q) {
    raw = '';
    j = start;
    while (j < line.length) {
      const d = line[j];
      if (d === '\\') { raw += d; j += 1; if (j < line.length) { raw += line[j]; j += 1; } continue; }
      if (d === "'" || d === '"') { raw += d; j += 1; continue; }
      if (/\s/.test(d) || ';|&<>()'.includes(d)) break;
      raw += d;
      j += 1;
    }
  }
  return { raw, j };
}
// 收尾字判定：<<- 去掉行首 tab 後要整行等於收尾字；<< 要整行相同（行首空白或行尾
// 其餘字元都是假收尾，內文繼續）。
function heredocTerminatorHit(line, opener) {
  return (opener.stripTabs ? line.replace(/^\t+/, '') : line) === opener.delim;
}
// 寫入目標運算子：> >> >| 1>（含 1>>、&>、&>>）後面接的檔名，以及 tee（含 tee -a）
// 後面的檔名。運算子前面不要求空白或行首（cat>p.py<<EOF 照樣算）；沒加引號時檔名
// 讀到空白或 ; & | < > ( ) 為止（>p.py<<EOF 的檔名是 p.py，>p.py) 的檔名是 p.py）。
const HEREDOC_WRITE_TARGET_RE = /(&>>|&>|1>>|1>\||1>|>>|>\||>)\s*('[^']*'|"[^"]*"|[^\s;&|<>()]+)/g;
// readhole6 F3：運算子前緊接著一個「獨立的檔案代號」（前面是行首、空白或 ; & | < > ( )，
// 數字 2-9）時，那條重定向收的是那個 fd 的輸出，不是標準輸出——目標檔不算寫入。數字黏在
// 字裡（x2>p.py 的 2 是字的一部分）照樣算。例外：同一行另有 >&N 或 1>&N、N 正是那個代號
// （cat <<EOF 2>p.py 1>&2），標準輸出會複製進該檔，仍然算。
function lineWritesScript(line, scriptPath, cwd) {
  for (const m of line.matchAll(HEREDOC_WRITE_TARGET_RE)) {
    const s = m.index;
    const d = s > 0 ? line[s - 1] : '';
    if (/[2-9]/.test(d)) {
      const db = s - 2;
      const standalone = db < 0 || /[\s;|&<>()]/.test(line[db]);
      const dupStdout = new RegExp(`(?:^|[\\s;|&<>()])1?>&${d}(?![0-9])`).test(line);
      if (standalone && !dupStdout) continue;
    }
    if (expand(m[2].replace(/^['"]|['"]$/g, ''), cwd) === scriptPath) return true;
  }
  const ws = words(line);
  for (let k = 0; k < ws.length; k++) {
    if (ws[k] !== 'tee') continue;
    for (let j = k + 1; j < ws.length; j++) {
      const w = ws[j];
      if (w === '|' || w === '||' || w === '&&' || w === ';' || w === '&') break;
      if (w.startsWith('-')) continue;
      if (expand(w, cwd) === scriptPath) return true;
    }
  }
  return false;
}
function heredocWriteBody(command, scriptPath, cwd) {
  const lines = String(command || '').split('\n');
  const bodies = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const openers = lineHeredocOpeners(line);
    // 引號追蹤只看單行，前一沒關的引號會讓這行看不準。同一行再用「不管引號」的方式數
    // 一次開頭：兩種數法相同就照逐段讀；不同（看不準）而這行又有寫入目標等於被執行的
    // 腳本，就把下一行起到整條命令結尾的全文放進結果，只前進一行，後面的行照常再掃。
    const plain = lineHeredocOpeners(line, true);
    // 不是 heredoc 開頭的行：下一行。是 heredoc 開頭：依序讀出每一段內文，全部讀完才往下
    // 一行；讀不到收尾就讀到結尾，照判。
    if (!openers.length && !plain.length) { i += 1; continue; }
    const same = openers.length === plain.length
      && openers.every((o, k) => o.delim === plain[k].delim && o.stripTabs === plain[k].stripTabs);
    if (!same) {
      if (lineWritesScript(line, scriptPath, cwd)) bodies.push(lines.slice(i + 1).join('\n'));
      i += 1;
      continue;
    }
    i += 1;
    const lineBodies = [];
    for (const opener of openers) {
      const body = [];
      while (i < lines.length && !heredocTerminatorHit(lines[i], opener)) { body.push(lines[i]); i += 1; }
      if (i < lines.length) i += 1;
      lineBodies.push(body.join('\n'));
    }
    // 這一行只要有任何一個寫入目標等於被執行的腳本，每一段內文全部放進結果。
    if (lineWritesScript(line, scriptPath, cwd)) bodies.push(...lineBodies);
  }
  return bodies;
}
// Heredoc bodies are data to the outer command, but an unquoted body still runs $(...) and backticks.
// Judge those substitutions as their own commands. Quoted delimiters are included: fail closed.
function heredocBodies(command) {
  const src = String(command || '');
  const bodies = [];
  let i = 0;
  let quote = '';
  let escaped = false;
  while (i < src.length) {
    const c = src[i];
    if (escaped) { escaped = false; i += 1; continue; }
    if (c === '\\' && quote !== "'") { escaped = true; i += 1; continue; }
    if (quote) { if (c === quote) quote = ''; i += 1; continue; }
    if (c === "'" || c === '"') { quote = c; i += 1; continue; }
    if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
      let j = i + 2;
      const stripTabs = src[j] === '-';
      if (stripTabs) j += 1;
      while (j < src.length && (src[j] === ' ' || src[j] === '\t')) j += 1;
      let delim = '';
      if (src[j] === "'" || src[j] === '"') {
        const q = src[j];
        const end = src.indexOf(q, j + 1);
        if (end < 0) { i = j + 1; continue; }
        delim = src.slice(j + 1, end);
        j = end + 1;
      } else {
        const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(j));
        if (!m) { i = j + 1; continue; }
        delim = m[0];
        j += delim.length;
      }
      const nl = src.indexOf('\n', j);
      if (nl < 0) { i = j; continue; }
      const lines = src.slice(nl + 1).split('\n');
      const body = [];
      let consumed = 0;
      for (const line of lines) {
        consumed += line.length + 1;
        const got = stripTabs ? line.replace(/^\t+/, '') : line;
        if (got.trim() === delim) break;
        body.push(line);
      }
      bodies.push(body.join('\n'));
      i = nl + 1 + consumed;
      continue;
    }
    i += 1;
  }
  return bodies;
}
// Each substitution as { text, start, end }: start is the index of the opener (`$(...`, a backtick, `<(...`) and
// end the index just past the closer, so the capture site can be located PER substitution (grok review
// quoted-fn-sub-uncomposed, 01MA31PZADQNSC3742QTZXHPYC): every occurrence is judged on its own word, never
// bound to the first one via indexOf.
function commandSubstitutions(body) {
  const src = String(body || '');
  const out = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '`') {
      const end = src.indexOf('`', i + 1);
      if (end > i) { out.push({ text: src.slice(i + 1, end), start: i, end: end + 1 }); i = end; }
      continue;
    }
    if ((src[i] === '$' || src[i] === '<' || src[i] === '>') && src[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      for (; j < src.length && depth > 0; j++) {
        if (src[j] === '(') depth += 1;
        else if (src[j] === ')') depth -= 1;
      }
      if (depth === 0) { out.push({ text: src.slice(i + 2, j - 1), start: i, end: j }); i = j - 1; }
    }
  }
  return out;
}
// Shell function definitions in the command text: `name() { body }`, `function name { body }` and
// `function name() { body }` (grok review function-kw-body-dropped, 01MA31PZADQNSC3742QTZXHPYC: the `function`
// keyword forms are collected into the same def map and judged at their call sites exactly like `name()`).
// The body text is collected so a CALL of the name can be re-judged as if the body ran there (grok review
// fn-consumer-skips-pattern, 01MA2PNGPK87CS0JBGD2CXVKJ3): the definition segment on its own is not judged —
// the body never runs at definition time — but a consumer of the call (`cat $(fn)`, `fn | xargs cat`) must
// see the body's find patterns, or a pattern naming a protected path slips past the guard through the call.
// A substitution body (`$(fn)`) is judged as its own text and carries no definition, so the depth-0 call
// also latches its defs in `fnDefsAtDepth0` for those recursions to consult.
let fnDefsAtDepth0 = null;
function shellFunctionDefs(command) {
  const src = String(command || '');
  const defs = new Map();
  // Collect a definition starting at `i` (the name's first character). Returns the index after the body, or
  // -1 when the text at `i` is not a definition (the caller then advances by one character). The caller
  // guarantees the word boundary (command separator / start for `name()`; the separator rule for
  // `function`, grok review function-kw-miscollect, 01MA31PZADQNSC3742QTZXHPYC).
  const collectDef = (i) => {
    // Name: `name()` form (the `()` follows) or `function name` / `function name()` form.
    let nameEnd = i;
    while (nameEnd < src.length && /[A-Za-z0-9_]/.test(src[nameEnd])) nameEnd++;
    const name = src.slice(i, nameEnd);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return -1;
    let p = nameEnd;
    // Optional `()` in both forms, whitespace allowed around the parens (`fn ()`, `fn ( )`, `fn()`).
    while (p < src.length && /\s/.test(src[p])) p++;
    if (src[p] === '(') {
      let q2 = p + 1;
      while (q2 < src.length && /\s/.test(src[q2])) q2++;
      if (src[q2] === ')') p = q2 + 1;
    }
    while (p < src.length && /\s/.test(src[p])) p++;
    // No `{` body found: NOT a definition — return -1 WITHOUT writing the map (an empty `defs.set(name, '')`
    // here made a later call site skip the empty body and miss the real definition's pattern).
    if (src[p] !== '{') return -1;
    // Body: one balanced `{ ... }` (nested braces ok). Unterminated body: take the rest of the text.
    let depth = 0; let q = p;
    for (; q < src.length; q++) {
      const ch = src[q];
      if (ch === "'" || ch === '"') { const e = src.indexOf(ch, q + 1); q = e < 0 ? src.length : e; continue; }
      if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) { q++; break; }
    }
    defs.set(name, src.slice(p + 1, depth === 0 ? q - 1 : src.length));
    return q;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"') {
      const end = src.indexOf(c, i + 1);
      i = end < 0 ? src.length : end;
      continue;
    }
    if (c === '#' && (i === 0 || /\s/.test(src[i - 1]))) { while (i < src.length && src[i] !== '\n') i++; continue; }
    // `function name` / `function name()` at the start of the text or after a command separator — not
    // mid-command: back over HORIZONTAL whitespace only (a newline before `function` is itself a
    // separator, so `echo function fn` stays a non-definition but `true\nfunction fn { … }` collects),
    // mirroring the `name()` branch's newline-in-separator rule (grok review function-nl-sep,
    // 01MA31PZADQNSC3742QTZXHPYC; function-kw-miscollect, 01MA31PZADQNSC3742QTZXHPYC).
    if (src.startsWith('function', i) && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1])) && /\s/.test(src[i + 8] || '')) {
      let j = i - 1;
      while (j >= 0 && /[ \t]/.test(src[j])) j--;
      if (j < 0 || /[\n;&|()]/.test(src[j])) {
        let k = i + 8;
        while (k < src.length && /\s/.test(src[k])) k++;
        if (k < src.length && /[A-Za-z_]/.test(src[k])) {
          const after = collectDef(k);
          if (after >= 0) { i = after - 1; continue; }
        }
      }
    }
    if (c !== '(' || src[i + 1] !== ')') continue;
    // `name()` at the start of the text or after a newline, `;`, `|`, `&`, `(` or `)` — not mid-command.
    let k = i - 1;
    while (k >= 0 && /[A-Za-z0-9_]/.test(src[k])) k--;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(src.slice(k + 1, i))) continue;
    let j = k;
    while (j >= 0 && /\s/.test(src[j])) j--;
    if (j >= 0 && !/[\n;&|()]/.test(src[j])) continue;
    const after = collectDef(k + 1);
    if (after >= 0) i = after - 1;
  }
  return defs;
}
// A command name that DEFINES shell functions (`fn() { ... }` / `function fn { ... }`): the definition is
// skipped here — the body is judged at its call sites instead (shellFunctionDefs), never at definition time.
function definesShellFunctions(ws) {
  if (!ws.length) return false;
  if (ws[0] === 'function') return ws.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ws[1] || '');
  return /^[A-Za-z_][A-Za-z0-9_]*\(\)$/.test(ws[0]);
}
// The tilde-expansion helper idiom `f() { local p=$1; [ "${p:0:1}" = "~" ] && p="$HOME${p:1}"; ... }` (seen in hangar
// seat-lifecycle.sh). `${p:1}` is opaque next to $HOME, so the bare-assignment rule failed closed on it. Exempt ONLY when
// (a) the value is exactly "$HOME${NAME:1}", (b) NAME is assigned from a positional parameter and nowhere else (so it never
// holds a literal path from the text), and (c) the assignment is gated by a `${NAME:0:1}` = "~" test, judged on a small shell tokenizer (shellListItems), not a regex: either a list of exactly `[ t ] && asg` that starts a list (never after `||`, `&&`, `|`; nothing chained after asg), or asg is the first command of the `then` block of `if [ t ]; then`. An argument naming the config dir is still
// judged at its own call site; `p=x/.claude; p="$HOME${p:1}"` fails (b) and stays denied.
function tildeExpandIdiom(command, name, rawVal) {
  const v = String(rawVal).replace(/^(['"])(.*)\1$/, '$2');
  if (v !== `$HOME\${${name}:1}` && v !== `\${HOME}\${${name}:1}`) return false;
  const src = maskShellComments(command);
  const lead = '(?:^|[;&|({]|\\n|\\b(?:then|do|else))\\s*';
  const all = src.match(new RegExp(`${lead}(?:local\\s+|declare\\s+|export\\s+|readonly\\s+)?${name}=`, 'g')) || [];
  const pos = src.match(new RegExp(`${lead}local\\s+${name}=["']?\\$\\{?[1-9]\\}?["']?(?=[\\s;&|)}]|$)`, 'g')) || [];
  if (pos.length !== 1 || all.length !== 2) return false;
  if (new RegExp(`\\b(?:read|mapfile|readarray|getopts)\\b[^;&|\\n]*\\b${name}\\b|\\bfor\\s+${name}\\b|printf\\s+-v\\s+${name}\\b`).test(src)) return false;
  const items = shellListItems(src);
  const want = (w) => { const x = String(w).replace(/^(['"])(.*)\1$/, '$2'); return x === `$HOME\${${name}:1}` || x === `\${HOME}\${${name}:1}`; };
  const isAsg = (ws) => ws.length === 1 && ws[0].startsWith(`${name}=`) && want(ws[0].slice(name.length + 1));
  const isTest = (ws) => ws.length === 5 && /^\[\[?$/.test(ws[0]) && /^\]\]?$/.test(ws[4])
    && (ws[1] === `\${${name}:0:1}` || ws[1] === `"\${${name}:0:1}"`) && /^==?$/.test(ws[2]) && (ws[3] === '"~"' || ws[3] === "'~'");
  const LEAD_KW = new Set(['then', 'do', 'else', '{']);
  const sepOk = (op) => op === '' || op === ';' || op === '\n' || op === '&' || op === '(';
  for (let i = 0; i < items.length; i++) {
    let ws = items[i].words;
    // (b) if [ t ]; then asg ... : asg is the first command of the then block.
    if (ws[0] === 'if' && isTest(ws.slice(1)) && i + 1 < items.length && (items[i + 1].sep === ';' || items[i + 1].sep === '\n') && items[i + 1].words[0] === 'then') {
      const rest = items[i + 1].words.slice(1);
      if (rest.length ? isAsg(rest) : (i + 2 < items.length && (items[i + 2].sep === ';' || items[i + 2].sep === '\n') && isAsg(items[i + 2].words))) return true;
    }
    // (a) a list of exactly `[ t ] && asg` that begins a list.
    let stripped = false;
    while (ws.length && LEAD_KW.has(ws[0])) { ws = ws.slice(1); stripped = true; }
    if (!isTest(ws) || !(stripped || sepOk(items[i].sep))) continue;
    const nx = items[i + 1];
    if (!nx || nx.sep !== '&&' || !isAsg(nx.words)) continue;
    const after = items[i + 2];
    if (after && !(after.sep === ';' || after.sep === '\n' || after.sep === ')')) continue;
    return true;
  }
  return false;
}
// Small shell tokenizer for tildeExpandIdiom: cuts text into simple commands, each with the operator that precedes it.
// Quotes, $(...), ${...} and heredoc bodies stay inside words / are skipped; comments must be masked by the caller.
function shellListItems(src) {
  const items = []; let words = []; let cur = ''; let sep = ''; let q = ''; let esc = false;
  const heredocs = [];
  const endWord = () => { if (cur !== '') { words.push(cur); cur = ''; } };
  const endItem = (op) => { endWord(); if (words.length) { items.push({ sep, words }); words = []; } sep = op; };
  const skipBalanced = (i, open, close) => { // returns index after the matching close, copying text into cur
    let depth = 0; let j = i;
    for (; j < src.length; j++) {
      if (src[j] === open) depth++;
      else if (src[j] === close && --depth === 0) { j++; break; }
    }
    cur += src.slice(i, j); return j;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (esc) { cur += c; esc = false; continue; }
    if (c === '\\' && q !== "'") { cur += c; esc = true; continue; }
    if (q) {
      cur += c; if (c === q) q = ''; continue;
    }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '$' && (src[i + 1] === '{' || src[i + 1] === '(')) { cur += '$'; i = skipBalanced(i + 1, src[i + 1], src[i + 1] === '{' ? '}' : ')') - 1; continue; }
    if (c === '<' && src.startsWith('<<<', i)) { cur += '<<<'; i += 2; continue; }
    if (c === '<' && src[i + 1] === '<') {
      const m = /^<<-?\s*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z_][A-Za-z0-9_]*))/.exec(src.slice(i));
      if (m) { heredocs.push({ tag: m[1] || m[2] || m[3], strip: src[i + 2] === '-' }); cur += m[0]; i += m[0].length - 1; continue; }
    }
    if (c === '\n') {
      // A line ending in `&&` / `||` / `|` continues into the next line: keep the pending operator, do not rewrite it to a newline.
      if (!(cur === '' && !words.length && (sep === '&&' || sep === '||' || sep === '|'))) endItem('\n');
      if (heredocs.length) {
        for (const h of heredocs) {
          for (;;) {
            if (i + 1 >= src.length) break;
            let e = src.indexOf('\n', i + 1); if (e < 0) e = src.length;
            const line = src.slice(i + 1, e); i = e;
            if ((h.strip ? line.replace(/^\t+/, '') : line) === h.tag) break;
          }
        }
        heredocs.length = 0;
      }
      continue;
    }
    if (/\s/.test(c)) { endWord(); continue; }
    if ((c === '|' && cur.endsWith('>')) || (c === '&' && (cur.endsWith('>') || src[i + 1] === '>'))) { cur += c; continue; }
    if (c === ';' || c === '|' || c === '&') {
      const op = (c === '|' || c === '&') && src[i + 1] === c ? c + c : c;
      if (op.length === 2) i++;
      endItem(op); continue;
    }
    if (c === '(' || c === ')') { endItem(c); continue; }
    cur += c;
  }
  endItem('');
  return items;
}
const LEAD_WRAP_RE = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:[({]|![ \t]|time\s|[0-9]+[<>]|[&<>])/;
// Redirect operators, including a leading fd (`2>`), `&>`, and an attached target (`<tool.sh`).
// A digit run already buffered is the fd, not a separate word (`2>&1`).
function readBalanced(s, i, open, close) {
  let depth = 0;
  let q = '';
  for (let j = i; j < s.length; j += 1) {
    const c = s[j];
    if (q) { if (c === '\\' && q !== "'") { j += 1; continue; } if (c === q) q = ''; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === open) depth += 1;
    else if (c === close && --depth === 0) return j + 1;
  }
  return s.length;
}
function redirAwareWords(segment) {
  const s = String(segment);
  const out = [];
  let i = 0;
  let cur = '';
  let q = '';
  const flush = () => { if (cur !== '') { out.push(cur); cur = ''; } };
  while (i < s.length) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === '\\' && q === '"' && s[i + 1]) { cur += s[i + 1]; i += 2; continue; }
      if (c === q) q = '';
      i += 1;
      continue;
    }
    if (c === '\\' && s[i + 1] === '\n') { i += 2; continue; }
    if (c === '\\' && s[i + 1]) { cur += s[i + 1]; i += 2; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; i += 1; continue; }
    if (c === '$' && s[i + 1] === '(') {
      flush();
      const end = readBalanced(s, i + 1, '(', ')');
      out.push(s.slice(i, end));
      i = end;
      continue;
    }
    if (c === '`') {
      flush();
      let j = i + 1;
      while (j < s.length && s[j] !== '`') { if (s[j] === '\\') j += 1; j += 1; }
      out.push(s.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (/\s/.test(c)) { flush(); i += 1; continue; }
    if (c === '<' || c === '>' || (c === '&' && s[i + 1] === '>')) {
      let prefix = '';
      if (/^\d+$/.test(cur) || /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(cur)) { prefix = cur; cur = ''; }
      else flush();
      let op = prefix + c;
      i += 1;
      if (c === '&') { op += s[i]; i += 1; }
      while (i < s.length && '<>&|'.includes(s[i])) { op += s[i]; i += 1; }
      let target = '';
      if (i < s.length && !/\s/.test(s[i]) && s[i] !== ';' && s[i] !== '|' && s[i] !== '&') {
        if (s[i] === '$' && s[i + 1] === '(') {
          const end = readBalanced(s, i + 1, '(', ')');
          target = s.slice(i, end); i = end;
        } else if (s[i] === '`') {
          let j = i + 1;
          while (j < s.length && s[j] !== '`') { if (s[j] === '\\') j += 1; j += 1; }
          target = s.slice(i, j + 1); i = j + 1;
        } else {
          let qq = '';
          while (i < s.length && (qq || (!/\s/.test(s[i]) && s[i] !== ';' && s[i] !== '|' && s[i] !== '&'))) {
            const ch = s[i];
            target += ch;
            if (qq) { if (ch === qq) qq = ''; }
            else if (ch === "'" || ch === '"') qq = ch;
            else if (ch === '\\' && s[i + 1]) { target += s[i + 1]; i += 2; continue; }
            i += 1;
          }
        }
      }
      out.push(target ? op + target : op);
      continue;
    }
    if (c === '|' || c === ';' || c === '(' || c === ')' || c === '&') { flush(); i += 1; continue; }
    cur += c;
    i += 1;
  }
  flush();
  return out;
}
function redirTok(tok) {
  const m = /^(?:&>>|&>|\{[A-Za-z_][A-Za-z0-9_]*\}|[0-9]+|&)?(?:<<<|<<-|<<|>>|>\||>&|<>|>|<)/.exec(tok);
  if (!m || m.index !== 0) return null;
  const op = m[0];
  const target = tok.slice(op.length);
  const stdinFile = /^(?:\d+)?<$/.test(op);
  return { op, target, stdinFile, needsTarget: target === '' };
}
// 守門修正
function interpreterLeadingOption(args) {
  for (const a of args) {
    if (!a) continue;
    if (a.startsWith('-') && a !== '-' && !/[`$]/.test(a)) return true;
    return false;
  }
  return false;
}
// 01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋一：直譯器的程式是第一個不是選項的參數，它後面的都是資料。
// 前面有選項時，只認得下列確定不吃值的；遇到別的選項就不知道下一個詞是值還是程式，整份不排除。
// node --test 不在內：它後面每個檔都會執行。
const NO_VALUE_OPTION = {
  python: /^-[IuBsSEObqv]+$/,
  python3: /^-[IuBsSEObqv]+$/,
  node: /^--(?:no-warnings|enable-source-maps|trace-warnings|trace-uncaught|expose-gc)$/,
  perl: /^-w$/,
  ruby: /^-w$/,
};
// 程式是第幾個參數；分不出來回 -1。
function interpreterProgramIndex(cmd, args) {
  let i = 0;
  while (i < args.length && (!args[i] || NO_VALUE_OPTION[cmd].test(args[i]))) i += 1;
  if (i >= args.length || /[`$]/.test(args[i]) || (args[i].startsWith('-') && args[i] !== '-')) return -1;
  return i;
}
function interpreterDataArgs(cmd, args, cwd, segment) {
  const i = interpreterProgramIndex(cmd, args);
  if (i < 0) return [];
  // 同一段裡還有替換時，參數可能是替換裡執行的檔：有選項的照舊整份不排除。
  if (interpreterLeadingOption(args) && commandRedefined(cmd)) return [];
  if ((interpreterLeadingOption(args) || args.some((a) => /^-[A-Za-z]*[ceEm]$/.test(a))) && /`|[$<>]\(/.test(segment)) return [];
  return args.slice(i + 1).map((a) => expand(a, cwd));
}
// 本席自己的對話檔交給直譯器程式當資料（操作員的卡 d-522f32f4，唯讀）。是不是本席沿用 ownProjectRoots 與
// isOwnProject，不另立判法。回傳 p 在本專案目錄底下的相對路徑，不在就回 null。
function ownProjectRel(p, payload) {
  if (isUnresolvedPath(p)) return null;
  for (const own of ownProjectRoots(payload)) if (isOwnProject(p, own)) return path.relative(own, p);
  return null;
}
function isOwnTranscript(raw, here) {
  if (!raw || HAS_GLOB.test(raw) || /[`\\]|\$(?!HOME\/|\{HOME\}\/)/.test(raw)) return false;
  const p = expand(raw, here.cwd || process.cwd());
  if (!p.endsWith('.jsonl') || !ownProjectRel(p, here)) return false;
  const st = cachedStat(p);
  return !st || st.isFile();
}
const OUTPUT_OPTION_RE = /^(?:-o|--out(?:put)?(?:-(?:file|path))?)$/;
// 一段命令去掉重導向與它的目標：words 是其餘的詞，stdin 是 < 的目標。
function splitRedirects(raw) {
  const out = { words: [], stdin: [] };
  const bare = (w) => String(w || '').replace(/^(['"])(.*)\1$/, '$2');
  for (let i = 0; i < raw.length; i++) {
    const red = redirTok(raw[i]);
    if (!red) { out.words.push(bare(raw[i])); continue; }
    const target = bare(red.needsTarget ? raw[++i] : red.target);
    if (red.stdinFile) out.stdin.push(target);
  }
  return out;
}
// 操作員的卡（d-522f32f4，唯讀）不含的用法：把本席對話檔當程式執行、用輸出選項寫進去、把整個目錄或萬用字元交給直譯器程式。
function ownTranscriptMisuse(cmd, rawCmd, segment, previous, here) {
  const cwd = here.cwd || process.cwd();
  const { words: ws, stdin } = splitRedirects(redirAwareWords(segment));
  const args = unwrapCommand(ws, 0).args;
  const program = scriptOperand(cmd, rawCmd, args);
  if (program && isOwnTranscript(program, here)) return expand(program, cwd);
  if (consumesStdin(cmd, args) && cmd !== 'ssh') {
    const fed = [...stdin];
    if (previous && previous.sep === '|') {
      const producer = unwrapCommand(words(previous.text), 0);
      if (['cat', 'head', 'tail'].includes(producer.cmd)) fed.push(...producer.args);
    }
    const hit = fed.find((a) => isOwnTranscript(a, here));
    if (hit) return expand(hit, cwd);
  }
  if (!INTERPRETERS.has(cmd)) return null;
  const projects = path.join(seatConfigDir(), 'projects');
  for (let i = 0; i < args.length; i++) {
    const eq = args[i].startsWith('-') ? args[i].indexOf('=') : -1;
    if (args[i].startsWith('-') && eq < 0) continue;
    const value = args[i].slice(eq + 1);
    if (!value || /[\s'"`();]/.test(value)) continue;
    if (OUTPUT_OPTION_RE.test(eq < 0 ? args[i - 1] || '' : args[i].slice(0, eq))) {
      const hit = targetDecision(value, here, { write: true }); if (hit) return hit;
      continue;
    }
    const glob = value.search(/[*?[\]{}]/);
    const p = expand(glob < 0 ? value : value.slice(0, value.lastIndexOf('/', glob) + 1) || '.', cwd);
    const rel = ownProjectRel(p, here);
    if (rel === null ? !(glob >= 0 && p === projects) : /^memory(?:\/|$)/.test(rel)) continue;
    if (glob >= 0 || cachedStat(p)?.isDirectory()) return p;
  }
  return null;
}
function trailingScriptArgPaths(segment, cwd) {
  const raw = redirAwareWords(segment);
  const words = [];
  for (let i = 0; i < raw.length; i += 1) {
    const red = redirTok(raw[i]);
    if (red) { if (red.needsTarget) i += 1; continue; }
    words.push(raw[i].replace(/^['"]|['"]$/g, ''));
  }
  const LEAD = new Set(['{', '}', '!', 'time', 'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'in', '[[', ']]']);
  while (words.length && LEAD.has(words[0])) words.shift();
  const parsed = unwrapCommand(words, 0);
  if (!parsed.cmd) return [];
  const cmd = parsed.cmd;
  const args = parsed.args || [];
  const shell = SHELLS.has(cmd) || cmd === 'dash';
  const afterLiteral = (list) => {
    const after = [];
    let dynamic = false;
    let took = false;
    for (const a of list) {
      if (!a || (a.startsWith('-') && !/[`$]/.test(a))) continue;
      if (/[`$]/.test(a)) { dynamic = true; continue; }
      if (!took) { if (!dynamic) took = true; continue; }
      after.push(expand(a, cwd));
    }
    return took ? after : [];
  };
  if (cmd === 'source' || cmd === '.') {
    let seen = false;
    const after = [];
    for (const a of args) {
      if (!a || a.startsWith('-')) continue;
      if (!seen) { seen = true; continue; }
      after.push(expand(a, cwd));
    }
    return after;
  }
  if (shell || INTERPRETERS.has(cmd)) {
    if (shell) {
      if (args.some((a) => a === '--command' || /^-[A-Za-z]*c/.test(a))) return [];
      // A shell with a leading option keeps the old whole-list drop: which word is the script stays ambiguous.
      if (interpreterLeadingOption(args)) return [];
      return afterLiteral(args);
    }
    return interpreterDataArgs(cmd, args, cwd, segment);
  }
  if (parsed.raw && (String(parsed.raw).includes('/') || String(parsed.raw).startsWith('.'))) return afterLiteral(args);
  return [];
}
// 01MAKJRRJ4GY3V1K0XDS49SZ5S 誤擋二。兩種寫法會讓一般檔案被當成要執行的程式：
//   { git add f        段落以 { 或 ( 開頭，redirectScriptDecision 把段裡每個檔都當程式掃；
//   sha=$(sha256sum f  段落在 | 切開，sha=$(sha256sum 看起來像環境變數設定，下一個詞 f 就成了命令。
// 只放掉整段都看得懂、而且那個命令不執行也不印出檔案內容的；同名函式存在時不算。
// 運算元不可以 - 開頭：有些選項會從檔案讀路徑或指令，看不懂的選項一律照舊掃描。git 只認下列明列的選項。
const OPERAND = '\\s+[A-Za-z0-9_./+:@%,=][A-Za-z0-9_./+:@%,=-]*';
const BARE_WORDS = `(?:${OPERAND})+`;
const GIT_PLAIN_OPTIONS = {
  add: '-A|--all|-u|--update|--',
  rm: '--cached|-r|-f|-q|--quiet|--',
  status: '-s|--short|--porcelain|--',
  commit: '-q|--quiet|-a|--all|--no-edit|-m|--',
};
const GROUPED_GIT_RE = new RegExp(`^\\s*(?:[({]\\s*)+git\\s+(?:${Object.entries(GIT_PLAIN_OPTIONS).map(([sub, opts]) => `${sub}(?:\\s+(?:${opts})(?=\\s|$)|${OPERAND})+`).join('|')})\\s*$`);
const GROUPED_SED_DELETE_RE = new RegExp(`^\\s*(?:[({]\\s*)+sed\\s+-i\\s+'(?:/[^/'\\\\[\\n]+/d;?)+'${BARE_WORDS}\\s*$`);
const CAPTURED_DIGEST_RE = new RegExp(`^\\s*[A-Za-z_][A-Za-z0-9_]*=\\$\\(\\s*(sha256sum|sha1sum|sha512sum|md5sum|wc|stat)${BARE_WORDS}\\s*$`);
function groupedNonExec(segment) {
  return (GROUPED_GIT_RE.test(segment) && !commandRedefined('git')) || (GROUPED_SED_DELETE_RE.test(segment) && !commandRedefined('sed'));
}
function capturedDigest(segment) {
  const m = CAPTURED_DIGEST_RE.exec(segment);
  return Boolean(m) && !commandRedefined(m[1]);
}
function redirectScriptDecision(segment, here, depth, deadline) {
  const cwd = here.cwd || process.cwd();
  const cands = String(segment).split(/[\s<>|&;()'"`\\$]+/).filter(Boolean);
  const leadWrap = LEAD_WRAP_RE.test(segment);
  const shells = new Set([...SHELLS, 'dash']);
  const isShell = (w, i) => shells.has(path.basename(w)) || (i === 0 && (w === 'source' || w === '.'));
  const files = [];
  for (let i = 0; i < cands.length; i++) {
    if (isShell(cands[i], i)) continue;
    const p = expand(cands[i], cwd);
    const st = cachedStat(p); if (!st) continue; if (st.isFile() && !hangarBinSeatTool(p) && !rootSbinHelperSkip(p, cwd)) files.push(p);
  }
  const dropArgs = new Set(trailingScriptArgPaths(segment, cwd));
  // 守門修正
  const plainOut = new Set();
  const alsoUsed = new Set();
  const stdinPaths = new Set();
  const rawRedir = redirAwareWords(segment);
  // Positional words with each redirect operator AND its target consumed (grok review
  // redir-target-as-script, 01MAKJRRJ4GY3V1K0XDS49SZ5S): a bare filter would drop the operator
  // but keep the target, so `python3 < /dev/null -I tool.py` would take /dev/null as the
  // interpreter word and `python3 < /etc/hosts db` would take /etc/hosts as the script.
  const positional = [];
  for (let i = 0; i < rawRedir.length; i += 1) {
    const red = redirTok(rawRedir[i]);
    if (red) {
      let target = red.target;
      if (red.needsTarget) target = (rawRedir[++i] || '').replace(/^['"]|['"]$/g, '');
      else target = String(target).replace(/^['"]|['"]$/g, '');
      if (target) {
        const targetPath = expand(target, cwd);
        (red.op === '>' || red.op === '>>' ? plainOut : alsoUsed).add(targetPath);
        if (red.op.includes('<')) stdinPaths.add(targetPath);
      }
      continue;
    }
    const word = rawRedir[i].replace(/^['"]|['"]$/g, '');
    if (word) {
      positional.push(word);
      alsoUsed.add(expand(word, cwd));
    }
  }
  // Only a direct, literal interpreter invocation with a distinct script can treat SQLite as data.
  const words = positional;
  const interpreter = path.basename(words[0] || '');
  const python = /^python(?:3(?:\.\d+)?)?$/.test(interpreter);
  let scriptIndex = 1;
  if (python) while (/^-[IBuEsO]+$/.test(words[scriptIndex] || '')) scriptIndex++;
  const script = words[scriptIndex];
  const forbidden = (word) => {
    const name = path.basename(word);
    return INTERPRETERS.has(name) || /^python3\.\d+$/.test(name) ||
      ['php', 'lua', 'dash', 'source', '.', 'exec', 'eval', 'xargs', 'env', 'ssh'].includes(name) || shells.has(name);
  };
  let scriptReal = null;
  if ((python || interpreter === 'node') && script && !script.startsWith('-') &&
      !words.some((word) => /[`$]/.test(word)) && !words.slice(1).some(forbidden)) {
    try {
      const scriptPath = expand(script, cwd);
      if (fs.statSync(scriptPath).isFile()) scriptReal = fs.realpathSync(scriptPath);
    } catch { /* ambiguous script: scan normally */ }
  }
  const dataArg = (p) => {
    if (!scriptReal || stdinPaths.has(p) || /<\(/.test(segment)) return false;
    try { return fs.realpathSync(p) !== scriptReal; } catch { return false; }
  };
  const judged = files.filter((p) => {
    if (dropArgs.has(p)) return false;
    if (plainOut.has(p) && !alsoUsed.has(p)) return false;
    return true;
  });
  if (cands.some((w) => INTERPRETERS.has(path.basename(w)) || path.basename(w) === 'ssh')) {
    // 只讀命令（grep、cat 這類）的樣式裡剛好有 ssh 這個字：不是在跑程式，寫入字樣只看命令本身。
    const readerOnly = HOOKS_READ_SAFE.has(words[0]) && !commandRedefined(words[0]) && !cands.some((w) => INTERPRETERS.has(path.basename(w))) && !/\$\(|`|[<>]\(/.test(segment);
    const hit = textWriteDecision(segment, here, { outerText: readerOnly }); if (hit) return hit;
    if (cands.some((w) => INTERPRETERS.has(path.basename(w)))) for (const p of judged) {
      const content = readBounded(p, { dataArg: dataArg(p) }); if (content === null) continue;
      const hit = textWriteDecision(content, here, { jsComments: !/^#!\s*\S*\/(?:env\s+)?(?:ba|z)?sh\b/.test(content) && (cands.some((w) => path.basename(w) === 'node') || /^#!\s*\S*\/(?:env\s+)?node\b/.test(content)) });
      if (hit) return hit;
    }
  }
  if (!cands.some(isShell) && (!leadWrap || (groupedNonExec(segment) && !files.some((p) => targetDecision(p, here, { write: true }))))) return null;
  const toks = [...String(segment).matchAll(/[^\s<>|&;()'"`\\$]+/g)];
  const shellToks = toks.filter((m, i) => isShell(m[0], i));
  if (shellToks.length && shellToks.every((m) => /^\s+-n(?:\s|$)/.test(segment.slice(m.index + m[0].length)))) return null;
  // 同一支腳本不重複往下追，避免遞迴過深：key 含 cwd（相對路徑在不同 cwd 指到不同檔）與
  // 當下的 dotglob 狀態；看過且不淺於這次就不重判，較淺時要重判（深處跳過的展開淺處才判得出來）。
  if (!here.scriptSeen) here.scriptSeen = new Map();
  for (const p of judged) {
    const nextDepth = Math.min(depth + 1, 4);
    const key = `${p}\0${cwd}\0${cmdDotglob ? 1 : 0}`;
    const seenAt = here.scriptSeen.get(key);
    if (seenAt !== undefined && seenAt <= nextDepth) continue;
    const content = readBounded(p, { dataArg: dataArg(p) }); if (content === null) continue;
    here.scriptSeen.set(key, nextDepth);
    const hit = bashDecision(content, { ...here, scriptPath: p, scriptLines: content.split('\n').length }, nextDepth, deadline);
    if (hit) return hit;
  }
  return null;
}
function bashDecision(command, payload, depth = 0, deadline = Date.now() + GLOB_EXPAND_TIMEOUT_MS, forceComposed = false) {
  // Latch dotglob from the outer text before judging substitutions, so a glob inside $(...) sees it.
  if (depth === 0) { cmdDotglob = false; fnDefsAtDepth0 = null; payload.scriptSeen = new Map(); redefinedNames = new Set(); }
  noteRedefinitions(String(command || ''));
  if (dotglobOn(command)) cmdDotglob = true;
  // Function bodies defined in THIS text, collected once: a call of the name is re-judged against its body
  // (grok review fn-consumer-skips-pattern, 01MA2PNGPK87CS0JBGD2CXVKJ3). Definitions do not run, so the
  // definition segment itself is skipped; the body is judged at the call site, composed when a consumer
  // reads the call's output. Collected BEFORE the substitution pass: a `$(fn)` body is judged as its own
  // text and carries no definition, so the depth-0 latch (fnDefsAtDepth0) must already be set when the
  // pass recurses into it.
  const fnDefs = shellFunctionDefs(command);
  if (depth === 0) fnDefsAtDepth0 = fnDefs;
  // Which substitutions are FUNCTION CALLS (`$(fn)`, a bare defined name): the body is re-judged from the
  // definition with the capture's own composition (an assignment capture stays uncomposed, a `cat $(fn)`
  // is composed), never through the forced-composed pass below (grok review fn-consumer-skips-pattern,
  // 01MA2PNGPK87CS0JBGD2CXVKJ3).
  const fnCallSubs = new Map();
  const subs = commandSubstitutions(command);
  if (fnDefs.size) for (const sub of subs) {
    const name = sub.text.trim();
    if (fnDefs.has(name)) fnCallSubs.set(sub, name);
  }
  if (depth < 4) {
    // Commands inside $(...), backticks and <(...) run with their stdout consumed by the outer command: judged with composed=true.
    for (const sub of subs) {
      if (fnCallSubs.has(sub)) {
        // A fn-call substitution: judge the BODY, composed exactly when the capture site consumes it.
        // `cat $(fn)` consumes (composed); an assignment capture `cwds="$(fn)"` stores and does not
        // consume (uncomposed — the train-cleanup -printf allow stays). The capture site is the text
        // immediately before the substitution: a pipe operator or a reader command word means consumed;
        // an `=`-assignment word means stored. Each substitution is located BY ITS OWN POSITION
        // (grok review quoted-fn-sub-uncomposed, 01MA31PZADQNSC3742QTZXHPYC): an earlier `cwds="$(fn)"`
        // must not bind a later `cat $(fn)`, and a quote character around the substitution is not an
        // assignment — only the word the substitution sits IN decides (`name=`, `local name=`,
        // `export name=` store; anything else consumes).
        const body = fnDefs.get(fnCallSubs.get(sub));
        if (body) {
          // The text before the substitution: `slice(0, sub.start)` ALREADY stops on the opener (`$(`, a
          // backtick, `<(`), so it is used as-is — stripping one more byte with a replace made `cwds="$(fn`
          // look like an assignment (`cwds`) and a `<(` opener point its `start` at `<` (grok review
          // capture-opener-misread, 01MA31PZADQNSC3742QTZXHPYC): `cwds=$(fn)` and `cwds=<(fn)` flipped from
          // composed to uncomposed and skipped pathArgs while bash still executed the substitution).
          const before = command.slice(0, sub.start);
          // The word the substitution sits in: strip one layer of quotes, then look at what remains before it.
          const openQ = /(["'])$/.exec(before);
          const wordBefore = openQ ? before.slice(0, -1) : before;
          // An assignment word stores the output (uncomposed): the word the substitution sits in ends in
          // `=` (`name=`, or a declaration keyword such as `local`/`export` followed by `name=`). A bare
          // quote, a pipe, a reader command or a bare word consumes it (composed). A process substitution
          // (`<(`/`>(`) is NEVER an assignment capture: its `start` points at `<`/`>`, not at the `$` of an
          // assignment value, so capture is forced false (composed) whatever precedes it.
          const opener = command[sub.start];
          const capture = (opener === '<' || opener === '>') ? false : /[A-Za-z_][A-Za-z0-9_]*=$/.test(wordBefore);
          const hit = bashDecision(body, payload, depth + 1, deadline, !capture);
          if (hit) return hit;
        }
        continue;
      }
      const hit = bashDecision(sub.text, payload, depth + 1, deadline, true);
      if (hit) return hit;
    }
    for (const body of heredocBodies(command)) {
      for (const sub of commandSubstitutions(body)) {
        const hit = bashDecision(sub.text, payload, depth + 1, deadline);
        if (hit) return hit;
      }
    }
    // A group whose closer is followed by a pipe or output redirect hands EVERY command inside it to that
    // consumer, but the per-segment sep shows the pipe next to the closer (`}`/`)`), never next to the
    // inner command: `{ find x; } | xargs cat` and `( find x ) | xargs cat` slipped through (readgroup1224).
    // Re-judge each composed group's inner text as its own command list with every segment composed
    // (nested groups inherit the outer consumer, so their spans are returned too). Purely additive: the
    // outer segments keep their own judgments below, and a group with nothing after its closer yields no
    // span and decides exactly as before.
    // Each span text is judged ONCE (readgroup2-1224 follow-up): an outer span's own recursion re-finds
    // every nested span, and re-judging the same text once per nesting level ran 24 piped levels to
    // ~7.5 s — past the 5 s gate deadline, where the gate gives up and allows. groupSeen remembers the
    // depth a text was judged at; a repeat at the same or deeper depth decides identically and is
    // skipped. Keyed by cwd (and script) because a `cd` in front of the group changes the directory the
    // inner text is judged against — see cwdBeforeGroup.
    const groupSeen = payload.groupSeen || (payload.groupSeen = new Map());
    const groupHomes = protectedHomes();
    for (const span of composedGroupSpans(command)) {
      const inner = command.slice(span.start + 1, span.end - 1);
      const cwd = cwdBeforeGroup(command.slice(0, span.start), payload, groupHomes);
      const key = `${payload.scriptPath || ''}\0${cwd}\0${inner}`;
      const seenAt = groupSeen.get(key);
      if (seenAt !== undefined && seenAt <= depth + 1) continue;
      groupSeen.set(key, depth + 1);
      const hit = bashDecision(inner, { ...payload, cwd }, depth + 1, deadline, true);
      if (hit) return hit;
    }
  }
  const homes = protectedHomes(); let cwd = payload.cwd || process.cwd(); let entered = null;
  const parts = splitCommandsWithSeps(command);
  const segments = parts.map((p) => p.text);
  const casePatterns = casePatternItems(command, parts);
  // Composition is a property of ONE command, not of the whole text (01MA2PNGPK87CS0JBGD2CXVKJ3). Testing the
  // joined text marked every segment composed as soon as any OTHER command on the line had a pipe or a
  // `$(...)`: a shell script full of unrelated pipelines (hangar train-cleanup.sh has 76) made its own
  // names-only `find ... -printf` look like `find ... | xargs cat`, so the pattern went back into pathArgs
  // and a harmless `--dry-run` was denied. A segment is composed when its own text carries a pipe,
  // substitution or process substitution, or when the operator after it feeds its stdout on (`|`, `&&`, `||`).
  const composedAt = parts.map((p) => (p.sep === '|' || p.sep === '&') || stdoutComposed(p.text));
  for (let si = 0; si < segments.length; si++) {
    const segment = segments[si];
    // This command's OWN composition. `forceComposed` marks a substitution body whose output another command
    // reads; the recursion hands that body as the whole text, so it rides on its single segment there. It must
    // NOT spread to sibling segments of a larger command — that is the same whole-text mistake as testing the
    // joined text, in the other direction (01MA2PNGPK87CS0JBGD2CXVKJ3).
    const segComposed = forceComposed || composedAt[si];
    // A shell function DEFINITION leads the segment: the body does not run at definition time, so the
    // definition itself is never judged. The body is judged where a CALL consumes it — see the fn-consumer
    // block below (grok review fn-consumer-skips-pattern, 01MA2PNGPK87CS0JBGD2CXVKJ3).
    if (definesShellFunctions(words(segment))) continue;
    let ws = words(segment); if (!ws.length) continue;
    // A compound-command keyword (`then asg`, `do asg`, `else asg`) leads the first command of its block: judge that command, not the keyword.
    let kw = 0; while (kw < ws.length - 1 && (ws[kw] === 'then' || ws[kw] === 'do' || ws[kw] === 'else')) kw++;
    if (kw) ws = ws.slice(kw);
    const parsed = unwrapCommand(ws, depth); let cmd = parsed.cmd;
    if (!cmd) {
      // Fail closed on bare assignments naming a protected config path when a subsequent
      // segment references that variable (e.g. D=~/.claude; cat $D/x).
      // Single-quoted literals starting with ~ or $ are not expanded by bash and are skipped.
      const raws = rawWords(segment).slice(kw);
      for (let k = 0; k < ws.length; k++) {
        const tok = ws[k];
        const eq = tok.indexOf('=');
        if (eq <= 0) continue;
        const name = tok.slice(0, eq);
        const val = tok.slice(eq + 1);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !val || /\s/.test(val)) continue;
        const rawTok = raws[k] || '';
        const rawEq = rawTok.indexOf('=');
        const rawVal = rawEq > 0 ? rawTok.slice(rawEq + 1) : '';
        if (/^'[^']*'$/.test(rawVal) && /^[~$]/.test(rawVal.slice(1))) continue;
        const refRe = new RegExp(`\\$(?:${name}(?![A-Za-z0-9_])|\\{${name}[^}]*\\})`);
        if (!segments.slice(si + 1).some((s) => refRe.test(s))) continue;
        if (tildeExpandIdiom(command, name, rawVal)) continue;
        const hit = targetDecision(val, { ...payload, cwd });
        if (hit) return hit;
      }
      continue;
    }
    ws = ws.slice(parsed.commandIndex);
    const rawFindArgs = cmd === 'find' ? rawWords(segment).slice(kw + parsed.commandIndex + 1) : null;
    const plainNameFind = cmd === 'find' && isPlainNameFind(ws.slice(1), rawFindArgs);
    const findStartsAtCwd = cmd === 'find' && !(ws[1] && !ws[1].startsWith('-') && !['!', '(', ')'].includes(ws[1]));
    if (cmd === 'cd') {
      const target = ws[1] === '--' ? ws[2] : ws[1];
      const hasRedir = ws.some((t) => /^(?:&>>?|\d*>[>|]?|\d*<)/.test(t));
      if (!target) { cwd = realOrLexical(process.env.HOME || require('node:os').homedir()); if (!hasRedir) continue; }
      else if (!/^(?:&>>?|\d*>[>|]?|\d*<)/.test(target)) {
        const p = expand(target, cwd);
        if (configRoot(p, homes)) entered = p; else cwd = p;
        if (!hasRedir) continue;
      }
    }
    if (entered) return entered;
    for (let i = 0; i < ws.length; i++) {
      const token = ws[i];
      if (['<', '>', '>>', '>|', '&>', '&>>', '1>', '1>>', '2>', '2>>', '<<<'].includes(token) && ws[i + 1]) {
        const target = targetDecision(ws[i + 1], { ...payload, cwd }, { write: token !== '<' && token !== '<<<', hooksRead: HOOKS_READ_SAFE.has(cmd) });
        if (target) return target;
      } else if (/^(?:&>>?|\d*>[>|]?|\d*<).+/.test(token)) {
        const m = token.match(/^(?:&>>?|\d*>[>|]?|\d*<)(.+)$/);
        if (m) { const target = targetDecision(m[1], { ...payload, cwd }, { write: token.includes('>'), hooksRead: HOOKS_READ_SAFE.has(cmd) }); if (target) return target; }
      }
    }
    if (depth < 3 && SHELLS.has(cmd)) {
      const cIndex = ws.findIndex((w) => w === '--command' || (/^-[A-Za-z]+$/.test(w) && w.slice(1).includes('c')));
      if (cIndex >= 0 && ws[cIndex + 1]) { const nested = bashDecision(ws[cIndex + 1], { ...payload, cwd }, depth + 1, deadline); if (nested) return nested; }
    }
    // A shell function CALL: re-judge the body collected from the same text as if it ran here.
    // A consumer of the output (`cat $(fn)`, `fn | xargs cat`) passes forceComposed down, so a find -path
    // pattern in the body re-enters pathArgs (grok review fn-consumer-skips-pattern, 01MA2PNGPK87CS0JBGD2CXVKJ3).
    // The substitution pass above already judged `$(fn)` bodies with forceComposed=true; this covers the
    // call sites that pass no substitution text: `fn | xargs cat` (a pipe segment, not a substitution) and
    // a bare `fn`. An assignment capture (`cwds="$(fn)"`) is judged by the substitution pass uncomposed
    // through this path, so the train-cleanup `-printf` allow stays. The defs come from this text, else
    // from the depth-0 text a substitution body was extracted from (fnDefsAtDepth0): `$(fn)` arrives here
    // as the bare word `fn` with no definition of its own.
    const callDefs = fnDefs.size ? fnDefs : fnDefsAtDepth0;
    if (depth < 3 && callDefs && callDefs.size && callDefs.has(cmd)) {
      const body = callDefs.get(cmd);
      if (body) {
        const hit = bashDecision(body, { ...payload, cwd }, depth + 1, deadline, segComposed);
        if (hit) return hit;
      }
    }
    const here = { ...payload, cwd };
    const misuse = ownTranscriptMisuse(cmd, parsed.raw, segment, parts[si - 1], here);
    if (misuse) return misuse;
    if (/[<>]/.test(segment) || LEAD_WRAP_RE.test(segment) || /\$\(|`|\\\n/.test(segment)) {
      const hit = redirectScriptDecision(segment, here, depth, deadline);
      if (hit) return hit;
    }
    // Interpreter -c/-e bodies and ssh remote commands: a body that names the path and writes.
    // 讀取守門修正: a multiline -c/-e body is judged whole, including a read on a later line.
    // readhole1b: a single-line -c/-e body that opens or lists a literal protected path is a read
    // of that file (the body IS the program), judged with the same reads pass; a body that only
    // mentions the path (comment, printed string, data file) has no open/list and still passes.
    if (INTERPRETERS.has(cmd) || cmd === 'ssh') {
      const inline = ws.slice(1).join(' ');
      const hit = textWriteDecision(inline, here)
        || (INTERPRETERS.has(cmd) && (inline.includes('\n') || OPEN_BODY_HINT.test(inline)) ? textWriteDecision(inline, here, { reads: true }) : null);
      if (hit) return hit;
    }
    if ((SHELLS.has(cmd) || INTERPRETERS.has(cmd)) && (segment.includes('<<<') || (si > 0 && parts[si - 1].sep === '|'))) {
      const fed = fedLiteral(segment, si > 0 ? segments[si - 1] : '', si > 0 ? parts[si - 1].sep : '');
      const take = fed && (fed.here ? programFromStdin(cmd, ws.slice(1)) : consumesStdin(cmd, ws.slice(1)));
      if (take) {
        if (!fed.opaque) {
          const hit = SHELLS.has(cmd)
            ? bashDecision(fed.body, here, depth + 1, deadline)
            : (textWriteDecision(fed.body, here) || textWriteDecision(fed.body, here, { reads: true }));
          if (hit) return hit;
        } else {
          const hit = textWriteDecision(fed.line, here, { reads: true });
          if (hit) return hit;
        }
      }
    }
    // Script bodies arriving on stdin (here-doc or pipe): judge the whole command text.
    // Inside a script FILE (depth > 0) judge only this here-doc body or the producer piped into it, not the whole file text.
    if (consumesStdin(cmd, ws.slice(1)) && (/<</.test(depth ? segment : command) || segments.length > 1)) {
      const text = depth ? stdinBodyText(command, segment, segments[si - 1]) : command;
      const hit = textWriteDecision(text, here, { outerText: true }); if (hit) return hit;
    }
    // A script file that runs: scan its content (first 256 KB) with the same rules; an unreadable path is not blocked here.
    let skipBodyScan = false;
    if (depth < 3) {
      const script = casePatterns.has(si) || (capturedDigest(segment) && !targetDecision(parsed.raw, here)) ? null : scriptOperand(cmd, parsed.raw, ws.slice(1));
      const scriptPath = script ? expand(script, cwd) : null;
      // Registered hangar bin tool: do not scan the script body. A direct read on this command line is judged above and in other segments.
      if (scriptPath && hangarBinSeatTool(scriptPath)) continue;
      // Root-owned, non-writable sbin helper (Fleet-Task 01MA4NE690VCZ1JR0YAKQ6YHEA 做法 B): skip ONLY the
      // body scan below. The user cannot write to the program, so what its body names is not a smuggling
      // channel; the command line is judged above and below exactly as before. Any condition failing (or a
      // stat failing) falls through to the scan. This must NOT `continue` the segment: that also skipped the
      // operand checks below, so `python3 <qualified helper> <config-dir path>` was waved through on the
      // strength of the helper's ownership — the argument is the user's word on the command line, not the
      // program's body, and is judged like any other operand.
      skipBodyScan = Boolean(scriptPath) && rootSbinHelperSkip(scriptPath, cwd);
      let content = skipBodyScan ? null : (script ? readBounded(scriptPath) : null);
      if ((cmd === 'source' || cmd === '.') && content === null) redefinedNames.add('*');
      // readhole3: 磁碟上讀得到的檔，與同一條命令裡每個寫到同一路徑的 heredoc 內文（> 與 >>、
      // 不論先後）全部各判一次，任一該擋就擋：守門無法從命令文字確定哪一次寫入真正生效
      // （覆寫可能被短路跳過，執行也可能排在覆寫之前）。skipBodyScan 與 depth 條件照舊。
      const heredocWrites = !skipBodyScan && script && depth === 0 ? heredocWriteBody(command, scriptPath, cwd) : [];
      // Shell scripts are judged by the commands they run (bashDecision) and only that: a shell script may merely name the config dir
      // (read-only mask, comment) next to unrelated redirections. An interpreter script (python, node, ...) is NOT shell source: its
      // lines are never re-parsed as command lines (`rg = json.loads(...)` is an assignment, not a read of `/`), only the text write rule applies.
      const judgeBody = (text) => {
        if (text === null) return null;
        const isShellScript = SHELLS.has(cmd) || cmd === 'source' || cmd === '.' || /^#!\s*\S*\/(?:env\s+)?(?:ba|z)?sh\b/.test(text);
        const isJsScript = !isShellScript && (cmd === 'node' || /^#!\s*\S*\/(?:env\s+)?node\b/.test(text));
        const childHome = !isShellScript && parsed.homeOverride !== null
          ? resolveHomeOverride(parsed.homeOverride, cwd)
          : null;
        // redirectScriptDecision may just have judged this same script with the same cwd and dotglob state: same key, same rule
        // (seen at this depth or shallower is not judged twice). The skip AND the record apply ONLY to the
        // disk-content copy (text === content): the key carries no content hash, so keying a heredoc body on
        // the path alone would skip the very body the run executes — judge every heredoc body, deduped by
        // content in the loop below.
        const diskCopy = text === content;
        const seenKey = `${scriptPath}\0${cwd}\0${cmdDotglob ? 1 : 0}`;
        const seenAt = diskCopy && isShellScript && here.scriptSeen ? here.scriptSeen.get(seenKey) : undefined;
        const judged = seenAt !== undefined && seenAt <= depth + 1;
        if (diskCopy && isShellScript && here.scriptSeen && !judged) here.scriptSeen.set(seenKey, depth + 1);
        const hit = judged ? null : isShellScript
          ? bashDecision(text, { ...here, scriptPath, scriptLines: text.split('\n').length }, depth + 1, deadline)
          // readhole1b: an interpreter script body that opens or lists a literal protected path is
          // judged for reads too, with the same candidates and exceptions as the write pass.
          : (textWriteDecision(text, here, { home: childHome, jsComments: isJsScript })
            || (OPEN_BODY_HINT.test(text) && textWriteDecision(text, here, { home: childHome, jsComments: isJsScript, reads: true })));
        return hit;
      };
      {
        const seen = new Set();
        for (const text of [content, ...heredocWrites]) {
          if (text === null || seen.has(text)) continue;
          seen.add(text);
          const hit = judgeBody(text);
          if (hit) return hit;
        }
      }
    }
    if (SHELLS.has(cmd) || cmd === 'ssh') continue;
    if (cmd === 'dd') {
      for (const a of ws.slice(1)) { const m = a.match(/^(if|of)=(.+)$/); if (!m) continue; const t = targetDecision(m[2], here, { write: m[1] === 'of', hooksRead: false }); if (t) return t; }
      continue;
    }
    const inPlace = (cmd === 'sed' && ws.some((x) => x === '--in-place' || x.startsWith('--in-place=') || /^-[A-Za-z]*i/.test(x) && !x.startsWith('--')))
      || (cmd === 'perl' && ws.some((x) => /^-[A-Za-z]*i/.test(x) && !x.startsWith('--')))
      || (cmd === 'awk' && ws.some((x, k) => x === '-i' && ws[k + 1] === 'inplace'));
    const recursive = (['grep','egrep'].includes(cmd) && ws.some((x, idx) => shortFlag(x, 'r') || shortFlag(x, 'R') || ['--recursive','--dereference-recursive','--directories=recurse','-drecurse'].includes(x) || (x === '-d' && ws[idx + 1] === 'recurse')))
      || ['rg','ugrep','ag','fd','find','du','tree'].includes(cmd)
      || (cmd === 'ls' && ws.some((x) => shortFlag(x, 'R') || x === '--recursive'));
    const descendFlag = (cmd === 'diff' && ws.some((x) => shortFlag(x, 'r') || x === '--recursive'))
      || (cmd === 'cp' && ws.some((x) => shortFlag(x, 'r') || shortFlag(x, 'R') || shortFlag(x, 'a') || ['--recursive', '--archive'].includes(x)))
      || (cmd === 'rm' && ws.some((x) => shortFlag(x, 'r') || shortFlag(x, 'R') || x === '--recursive'))
      || (cmd === 'rsync' && ws.some((x) => shortFlag(x, 'r') || shortFlag(x, 'a') || ['--recursive', '--archive'].includes(x)))
      || (cmd === 'zip' && ws.some((x) => shortFlag(x, 'r') || x === '--recurse-paths'))
      || cmd === 'tar';
    const excluded = ws.some((x) => x === '--exclude-dir=.claude' || (x === '-g' && ws[ws.indexOf(x) + 1] === '!.claude'))
      || /-not\s+-path\s+['"]?\*\/\.claude\*/.test(segment) || /(?:^|\s)-prune\b/.test(segment) && /\.claude/.test(segment);
    const descend = (recursive || descendFlag) && !excluded;
    const procLinks = cmd === 'readlink' ? readlinkProcOperands(ws.slice(1), cwd) : null;
    const read = READ_COMMANDS.has(cmd) || Boolean(procLinks); const write = WRITE_COMMANDS.has(cmd) || inPlace;
    if (read || write) {
      let pathArgs;
      if (cmd === 'find' && plainNameFind) {
        pathArgs = plainNameFindDirs(ws.slice(1));
      } else if (cmd === 'find') {
        pathArgs = findStartsAtCwd ? ['.'] : [];
        const args = ws.slice(1);
        // Pattern operands (-path/-name/-regex/...) are matched against entry names, never opened as paths: find
        // does not read the pattern text. The old walk judged the pattern as a path operand, which was the misfire
        // (01MA2PNGPK87CS0JBGD2CXVKJ3): `-path '/proc/[0-9]*/cwd'` resolves each pid dir through its cwd symlink
        // into a protected home even though the command only prints link targets. Patterns are filters: skipped —
        // UNLESS the matched results are fed to a content action (grok review find-path-exec-bypass, same task):
        // -exec/-execdir/-ok/-okdir consume the matches inside find, and a composed pipeline (| xargs ...) turns
        // -print/-printf output into reads, so there a pattern naming a protected path is judged with pathArgs.
        // A standalone -print/-printf/-ls find keeps the exemption.
        const patternRe = /^-(?:path|ipath|regex|iregex|name|iname)(?:$|[!=])/;
        const contentAction = args.some((a) => ['-exec', '-execdir', '-ok', '-okdir'].includes(a));
        const patterns = [];
        let pendingPattern = false;
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if (pendingPattern) { pendingPattern = false; if (!a.startsWith('-')) {
            // An unquoted glob operand is expanded by the shell in the current directory before find runs;
            // judge it as a path word, not as a find pattern filter.
            if (rawHasUnquotedGlob(rawFindArgs && rawFindArgs[i])) pathArgs.push(a);
            else patterns.push(a);
            continue;
          } }
          if (a === '-D') { i++; continue; }
          if (/^-(?:[HLP]+|O[0-9]+)$/.test(a)) continue;
          if (['-exec', '-execdir', '-ok', '-okdir'].includes(a)) {
            const nested = [];
            while (++i < args.length && args[i] !== ';' && args[i] !== '+') {
              const word = args[i].replace(/\{\}/g, 'placeholder');
              nested.push(word);
              if (!word.startsWith('-')) pathArgs.push(word);
            }
            if (nested.length && depth < 3) {
              const shellWords = nested.map((x) => "'" + x.replace(/'/g, "'\\''") + "'").join(' ');
              const hit = bashDecision(shellWords, { ...payload, cwd }, depth + 1, deadline);
              if (hit) return hit;
            }
            continue;
          }
          if (patternRe.test(a) || (/^-i?lname$/.test(a) && /^\/?\*/.test(args[i + 1] || '')) || (/^-i?wholename$/.test(a) && args[i + 1]?.startsWith('*'))) {
            const eq = a.indexOf('=');
            if (eq >= 0) continue;   // `-name=pat` form: the value is part of the option token
            pendingPattern = true;
            continue;
          }
          if (!a.startsWith('-') && !['!', '(', ')', ';', '+'].includes(a)) pathArgs.push(a);
        }
        if ((contentAction || segComposed) && patterns.length) {
          for (const pat of patterns) pathArgs.push(unquote(pat));
        }
      } else {
        pathArgs = procLinks ? procLinks.filter((a) => a.startsWith('/proc/')) : classifyOperands(cmd, ws.slice(1)).paths;
      }
      for (const arg of pathArgs) {
        if (/^(?:\d*[<>])/.test(arg)) continue;
        if (arg === '<' || arg === '>' || arg === '>>' || arg === '2>' || arg === '<<<') continue;
        if (opaqueAdjacentProtected(arg)) { if (!deniedTrigger.has(arg)) deniedTrigger.set(arg, arg); return arg; }
        // namesOnly (01MA2PNGPK87CS0JBGD2CXVKJ3): non-recursive ls/stat name entries and metadata, never file
        // content. A glob match whose final segment resolves into a protected home (e.g. /proc/<pid>/cwd whose
        // target is a seat home) leaks no setting content, so the walk treats such a leaf as a miss. find is
        // excluded: -printf/-exec can emit content. Content readers keep the full leaf check.
        const namesOnly = !write && !descend && !segComposed && ['ls', 'stat'].includes(cmd);
        if (!forceComposed && (cmd === 'readlink' ? !commandRedefined(cmd) : depth === 0 && procStatusCommand(command)) && procLinkStatusOnly(cmd, procLinks || ws.slice(1), arg) && outputOnlyFiltered(parts, si)) continue;
        const opts = { write, hooksRead: HOOKS_READ_SAFE.has(cmd), descend, deadline, variant: true, namesOnly };
        for (const variant of expandArgVariants(arg)) {
          // Inside an executed script body (depth > 0) a spent deadline stops glob walks: the word is judged as the literal
          // path it names. Otherwise a long script on a loaded host fails closed on any word with `[`/`{` (01M9KT26PG).
          const globWord = HAS_GLOB.test(variant) && !literalBracesOnly(variant);
          // 讀取守門修正: the literal fallback is only for a script file body. A function body or
          // command substitution on the same command keeps the depth-0 rule and denies once the deadline is spent.
          const spent = globWord && Boolean(payload.scriptPath) && Date.now() >= deadline;
          // Known trade-off (PM ruling on 01M9KT26PG): a glob that spells a config path inside a script body is let through
          // once the deadline is spent, never silently: one gate-mode row per script per call (path, lines, ms used).
          if (spent) logDeadlineLiteral(payload, deadline);
          const walk = globWord && !spent;
          const target = walk
            ? (globReachesConfig(variant, cwd, homes, { ...payload, cwd }, opts) ? expand(variant, cwd) : null)
            : targetDecision(variant, { ...payload, cwd }, opts);
          if (target) { if (!deniedTrigger.has(target)) deniedTrigger.set(target, arg); return target; }
        }
      }
    }
    if (recursive && !excluded) {
      const recursivePaths = cmd === 'find' && plainNameFind
        ? plainNameFindDirs(ws.slice(1))
        : cmd === 'find' && findStartsAtCwd
          ? ['.', ...classifyOperands(cmd, ws.slice(1)).paths]
          : classifyOperands(cmd, ws.slice(1)).paths;
      for (const arg of recursivePaths) {
        if (arg.startsWith('-')) continue;
        const p = expand(arg, cwd);
        // A non-red-line seat account listing names (find without exec/ok/fprint) from its OWN home is allowed.
        if (cmd === 'find' && !segComposed && ownSeatHomeNamesOnly(p, ws)) continue;
        if (ancestorOfHome(p, homes)) { if (!deniedTrigger.has(p)) deniedTrigger.set(p, arg); return p; }
      }
    }
  }
  return null;
}
// Plain document writes: a command made ONLY of the lines below runs no text it writes, so a quoted here-doc body
// saved to a .md/.txt file is data. Returns the command with those bodies removed, or null when any line is not listed.
function stripDocHeredocs(command) {
  if (/[\r\0]/.test(command)) return null;
  const doc = '[A-Za-z0-9_./-]+\\.(?:md|txt)'; const w = '[A-Za-z0-9_./-]+';
  const catRe = new RegExp(`^cat(?: >>? ?${doc})? ?<<'([A-Za-z_][A-Za-z0-9_]*)'(?: ?>>? ?${doc})?$`);
  const closeRe = new RegExp(`^\\}(?: ?>>? ?${doc})?$`);
  const plainRe = new RegExp(`^(?:mkdir -p(?: ${w})+|cd ${w}|ls(?: -[A-Za-z0-9]+)?(?: ${w})*|wc(?: -[lcw]+)?(?: ${w})+|git(?: -C ${w})? rev-parse(?: --short)? [0-9a-f]{4,40}|set -eu?)$`);
  const callRe = new RegExp(`^([A-Za-z_][A-Za-z0-9_]*)(?: ?>>? ?${doc})?$`);
  const lines = command.split('\n'); const out = []; const fns = new Set(); let open = 0; let bodies = 0;
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i].trim(); out.push(l);
    if (l === '' || l.startsWith('#')) continue;
    const def = /^([A-Za-z_][A-Za-z0-9_]*)\(\) ?\{$/.exec(l);
    if (def) { if (open || /^(?:cat|mkdir|cd|ls|wc|git|set)$/.test(def[1])) return null; fns.add(def[1]); open++; continue; }
    if (l === '{') { open++; continue; }
    if (closeRe.test(l)) { if (--open < 0) return null; continue; }
    if (l.startsWith('{ ')) { open++; l = l.slice(2).trim(); }
    const cmds = l.split(/ ?(?:;|&&) ?/);
    for (let k = 0; k < cmds.length; k++) {
      const c = cmds[k];
      if (c === '' && k === cmds.length - 1 && k > 0) continue;
      if (closeRe.test(c) && k > 0) { if (--open < 0) return null; continue; }
      const h = catRe.exec(c);
      if (h) {
        if (k !== cmds.length - 1) return null;
        let j = i + 1; while (j < lines.length && lines[j] !== h[1]) j++;
        if (j >= lines.length) return null;
        out.push(h[1]); i = j; bodies++; continue;
      }
      const call = callRe.exec(c);
      if (!(plainRe.test(c) || (call && fns.has(call[1])))) return null;
    }
  }
  return open === 0 && bodies ? out.join('\n') : null;
}
function denyExtra(payload, hit) { try {
  const raw = deniedTrigger.get(hit); let extra = raw === undefined ? '' : ` 觸發字：${String(raw).replace(/\r?\n/g, ' ').slice(0, 80)}`; if (payload.tool_name !== 'Bash') return extra;
  const orig = (payload.tool_input || {}).command || ''; if (orig.length > 16384 || performance.now() - (deniedTrigger.started ?? performance.now()) > 300) return extra; let s = orig;
  for (const b of heredocBodies(s)) if (b) s = s.replace(`\n${b}`, '\n');
  if (/\bgit\b[^\n;&|]*\bcommit\b/.test(s)) s = s.replace(/\s-[A-Za-z]*m\s*(?:"(?:[^"\\]|\\.)*"|'[^']*')/g, '');
  return s === orig || bashDecision(s, payload) ? extra : `${extra} 這段是文字內容的話，請用 Write 工具寫成檔案，再用檔名引用（git commit -F 檔案）`;
} catch { return ''; } }
function deny(p, extra = '') {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason:
    `這個操作會讀到真正的 Claude 預設設定目錄（${p}）。依紅線要操作員本人的卡才能讀；直接讀自己這席的 session 檔（~/.claude/projects/<本專案>/）才不受限。 [claude-home-read-guard]`
    + require('./lib/gate-hint.js').gateHint('只讀自己專案的 session 檔（~/.claude/projects/<本專案>/）；要看別席設定就開 fleet task 請操作員處理', 'hooks/README.md') + extra } };
}
function handle(payload) {
  if (payload?.hook_event_name !== 'PreToolUse') return null;
  cmdDotglob = false;
  lstatByPath.clear();
  statByPath.clear();
  resolvedByPathKey.clear();
  protectedHomesCache = null;
  deniedTrigger.clear(); deniedTrigger.started = performance.now();
  seenClass = 0;
  bodiesRead = new Set();
  const name = payload.tool_name; const input = payload.tool_input || {}; let hit = null; let rule = 'targetDecision';
  if (name === 'Bash') {
    const command = input.command || '';
    hit = bashDecision(command, payload); rule = 'bashDecision';
    if (hit) { const rest = stripDocHeredocs(command); if (rest !== null && !bashDecision(rest, payload)) hit = null; }
    if (mentionsFleetDrift(command)) {
      if (!(driftCommandExact(command) && driftGrantUsed())) { if (!hit) rule = 'fleetDrift'; hit = hit || driftMdPath(); }
      else hit = null;
    }
  } else if (name === 'Read') {
    hit = targetDecision(input.file_path, payload);
    if (hit && typeof input.file_path === 'string' && expand(input.file_path, payload.cwd || process.cwd()) === driftMdPath() && driftGrantUsed()) hit = null;
  }
  else if (['Edit','Write','MultiEdit','NotebookEdit'].includes(name)) hit = targetDecision(input.file_path || input.notebook_path, payload, { write: true });
  else if (name === 'Grep' || name === 'Glob') {
    const root = expand(input.path || payload.cwd || '.', payload.cwd || process.cwd());
    hit = targetDecision(root, payload);
    if (!hit && name === 'Glob' && globReachesConfig(input.pattern, root, protectedHomes(), payload)) { hit = root; rule = 'globReachesConfig'; }
    if (!hit && name === 'Grep' && ancestorOfHome(root, protectedHomes())) { hit = root; rule = 'ancestorOfHome'; }
  }
  if (hit && name === 'Bash' && /^\s*(?:tar|find|sha256sum)\s/.test(input.command || '') &&
      cardGrants('copy', true).some((g) => copyCommandAllowed(input.command, payload, g))) hit = null;
  if (hit && rule === 'fleetDrift') deniedTrigger.set(hit, 'fleet-drift');
  if (hit) { recordDenyRow(rule, hit); noteClass(pathClass(String(hit), protectedHomes())); }
  return hit ? deny(hit, denyExtra(payload, hit)) : null;
}
// A deny row for the 7-day count. Never throws; the verdict does not depend on it.
function recordDenyRow(rule, hit) {
  try {
    const text = String(hit);
    const operatorDir = !isUnresolvedPath(text) && /(^|\/)\.claude(\/|$)/.test(text);
    require('./lib/gate-mode.js').recordDeny('claude-home-read-guard', { rule, hit: text, operatorDir });
  } catch { /* logging must never change the verdict */ }
}
// The same command again within two minutes of a block (_shared/guard-resend.js).
function resendKeyOf(payload) {
  const guard = { expand, readScript: readBounded, isProtected: (p) => CRED_NAME.test(path.basename(p)) || Boolean(configRoot(p, protectedHomes())) };
  return require('./_shared/guard-resend.js').resendKey(payload, guard, [__filename, path.join(__dirname, 'claude-home-redline-accounts.json'), cardDir()]);
}
// For whoever stopped this guard before it could answer: the chain, or the shell when the chain itself died.
function rememberBlocked(payload) {
  try { const id = resendKeyOf(payload); if (id) require('./_shared/guard-resend.js').remember(id.key); } catch { /* judged as usual next time */ }
}
// One run: a resend is blocked without judging. A new block is remembered when every script body that was read is part of
// the key; otherwise a repaired script would stay blocked.
function runGuard(payload) {
  const resend = require('./_shared/guard-resend.js');
  let id;
  try {
    if (payload.tool_name === 'Bash' && resend.anyRecent()) {
      id = resendKeyOf(payload);
      if (id && resend.isResend(id.key)) {
        require('./_shared/hook-log.js').recordGate('claude-home-read-guard', 'resend_blocked', 0, JSON.stringify(payload));
        return JSON.parse(require('./_shared/guard-progress.js').denyText(resend.RESEND_REASON));
      }
    }
  } catch { id = undefined; }
  const result = handle(payload);
  if (result && payload.tool_name === 'Bash') try {
    const read = bodiesRead;
    bodiesRead = new Set();
    if (id === undefined) id = resendKeyOf(payload);
    if (id && [...read].every((f) => id.files.has(f))) resend.remember(id.key);
  } catch { /* judged as usual next time */ }
  return result;
}
if (require.main === module) {
  let payload = null;
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); }
  catch (e) { process.stderr.write(`claude-home-read-guard: unreadable input; allowing (${e.message})\n`); }
  if (payload) {
    try { const result = runGuard(payload); if (result) process.stdout.write(JSON.stringify(result)); }
    catch (e) {
      process.stderr.write(`claude-home-read-guard: internal error (${e.message})\n`);
      process.stdout.write(require('./_shared/guard-progress.js').denyText());
    }
  }
}
module.exports = { handle, expand, protectedHomes, targetDecision, bashDecision, isPlainNameFind };
module.exports.rememberBlocked = rememberBlocked;
