#!/usr/bin/env node
'use strict';
require('./_shared/hook-log.js').armStats('claude-home-read-guard', module);

// PreToolUse Claude default-config boundary. Card exceptions (never enabled by default):
// d-522f32f4 / d-7436a800: read this seat's own project's session files; writes only in its memory/.
// d-d031e0de: AUTOPILOT_CLAUDE_HOME_EXCEPTION=usage permits own-home projects/**/*.jsonl reads only.
// PM 01MB1SYP: the fixed shape `node scripts/measure-session-usage.js [path]` (cwd-relative) is always
// allowed — the script prints model/timestamp/token counts only, never session content.
// d-4b987a63: AUTOPILOT_CLAUDE_HOME_EXCEPTION=updater permits own-home plugins/** and settings.json.
// copy grant (card-bound, mode=copy, items+dest+expires_at): read-only tar -c / find / sha256sum over the listed own-home items, never credential-named files.
const fs = require('node:fs');
const path = require('node:path');
let collectLiteralVars, substituteLiteralVars, resetLiteralVarBudget;
try { ({ collectLiteralVars, substituteLiteralVars, resetLiteralVarBudget } = require('./lib/shell-literal-vars')); }
catch { collectLiteralVars = () => new Map(); substituteLiteralVars = (t) => [String(t ?? '')]; resetLiteralVarBudget = () => {}; }
let currentLiteralVars = null;
const deniedTrigger = new Map();
// 被拒時「整個自己的專案目錄被交給直譯器」的目錄（guardmsg4b，01MAHJ9DHE0ZHNA2NJV09P8M1R）：
// 只換 deny 訊息裡的那一句話，不改判定。handle() 每輪清掉。
const ownDirToInterp = new Set();

const READ_COMMANDS = new Set('cat head tail less more grep egrep rg ugrep ag find fd jq sed awk ls stat tree du tar zip xxd od strings diff python python3 node ruby perl sqlite3 base64 file wc sha256sum'.split(' '));
const WRITE_COMMANDS = new Set('cp mv rsync install ln tee truncate touch mkdir rm rmdir chmod chown'.split(' '));
const INTERPRETERS = new Set('python python3 node ruby perl'.split(' '));
const SHELLS = new Set(['bash', 'sh', 'zsh']);
const SCRIPT_SCAN_BYTES = 256 * 1024;
// Hangar bin seat tools (hooks/lib/seat-tool-allowlist.json). Executing one of these from
// */hangar/bin/<name> does not deny on what the script body might read. The command line itself is still judged.
// `pinned` tools are exempt only while the script and every file it sources still have the published sha256.
let seatToolNames = null;
let pinnedTools = {};
function seatToolAllowlist() {
  if (seatToolNames) return seatToolNames;
  seatToolNames = new Set();
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'lib', 'seat-tool-allowlist.json'), 'utf8');
    const json = JSON.parse(raw.replace(/^(?:\/\/[^\n]*\n)+/, ''));
    for (const name of json.tools || []) seatToolNames.add(String(name));
    pinnedTools = json.pinned || {};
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
// A pinned tool is exempt only when the whole command is one plain call of it: [cd DIR &&] [bash] TOOL ARGS [2>&1]
// [| head/tail]. No assignment, wrapper, expansion, glob, redirect or second command fits that shape, so nothing
// can swap the tool, a lib it sources or its environment between this hash check and the run. The tool finds its
// libs beside the path it was called by, so that path and every pinned file must be the real ones, not links.
// Only the body scan is skipped: the arguments are judged like any other command's.
const PIN_WORD = '[A-Za-z0-9_./:@%+,=~-]+';
const PIN_ARG = `(?:${PIN_WORD}|"${PIN_WORD}"|'${PIN_WORD}')`;
const PINNED_CALL_RE = new RegExp(`^[ \\t]*(cd[ \\t]+${PIN_ARG}[ \\t]*&&[ \\t]*)?(?:bash[ \\t]+)?([A-Za-z0-9_./~-]+)(?:[ \\t]+${PIN_ARG})*(?:[ \\t]+2>&1)?(?:[ \\t]*\\|[ \\t]*(?:head|tail)(?:[ \\t]+-[0-9n]+)?(?:[ \\t]+[0-9]+)?)?[ \\t]*\\n?$`);
function pinnedSeatTool(resolved, command, cwd) {
  if (!resolved || isUnresolvedPath(resolved)) return false;
  seatToolAllowlist();
  const base = path.basename(resolved);
  const pins = Object.hasOwn(pinnedTools, base) ? pinnedTools[base] : null;
  const call = pins && PINNED_CALL_RE.exec(String(command));
  if (!call || !Object.hasOwn(pins, base) || (call[1] && !/^[/~]/.test(call[2]))) return false;
  const binDir = path.dirname(resolved);
  if (path.basename(binDir) !== 'bin' || path.basename(path.dirname(binDir)) !== 'hangar') return false;
  // Compared as written, never normalised: the kernel follows a link before `..`, and a name without a slash is
  // looked up in PATH, so either could run another file than the one hashed here.
  const word = expandHomeVars(call[2]);
  if (!word.includes('/') || (word[0] === '/' ? word : `${cwd}/${word.replace(/^\.\//, '')}`) !== resolved) return false;
  if (Object.keys(process.env).some((k) => /^(?:BASH_ENV$|BASH_FUNC_|GRD_|LD_)/.test(k))) return false;
  try {
    return Object.entries(pins).every(([rel, sha]) => {
      const file = path.join(binDir, rel);
      return fs.realpathSync(file) === file && require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex') === sha;
    });
  } catch { return false; }
}
// Words in an interpreter body / stdin script that mean the named path is being written, not just read.
const WRITE_HINT = /(?:\bopen\s*\([^)]*,\s*['"][^'"]*[wax+]|\bwrite|appendFile|createWriteStream|\bunlink|\brename|\bcopyFile|\bshutil\.|\bos\.(?:remove|replace)|\bsed\s+(?:-\w*i|--in-place)|\btee\b|\bcp\b|\bmv\b|>|\binstall\b|\bln\b|\btruncate\b|\bdd\b|\brsync\b|\bperl\s+-\w*i|\.dump\b|\bsave\b)/;
// Words in an interpreter body that mean a named path is being opened or listed, not merely mentioned
// (readhole1b: a body executed as a program that open()/Path()/listdir()s a literal config-dir path).
const OPEN_BODY_HINT = /\b(?:open\s*\(|Path\s*\(|listdir|scandir|iterdir|read_text|readFile(?:Sync)?\s*\(|readdir(?:Sync)?\s*\(|File\.read)/;
// hooks-read grants (d-194fa034) cover only commands that cannot write: no sed/awk/perl/python/node -i, no find -delete/-exec, no fd -x, no xxd -r, no tree -o, rg/ugrep/ag --pre, file -C.
const HOOKS_READ_SAFE = new Set('cat head tail grep egrep jq ls stat du diff strings wc'.split(' '));   // only commands with no output-file, exec or compile flag (review: tree -o, rg --pre, file -C wrote)

const PY_INTERPRETER_RE = /^python(?:3(?:\.\d+)?)?$/;
// 動態執行字樣：-c 稿被當資料判讀時（dataArg），程式本體裡出現任何一個就照舊掃描（fail closed）。
// exec/spawn 當詞幹比對（含 os.execv、loader.exec_module、os.spawnl、posix_spawn 這類接續），
// 其餘整字比對；不分大小寫。execfile／os.system／os.popen 分別被 exec 詞幹與整字 system／popen 覆蓋。
const DYNAMIC_EXEC_RE = /(?:exec|spawn|\beval\b|\bcompile\b|\brunpy\b|\bimport_module\b|\b__import__\b|\bload_extension\b|\bpopen\b|\bsystem\b|\bimportlib\b|\bmarshal\b|\bpickle\b|\bctypes\b|\bpdb\b|\bInteractiveInterpreter\b|\bgetattr\b|\bglobals\b|\bvars\b|\b__builtins__\b|\bsubprocess\b|\bpty\b)/i;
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
// 01MAKP7V4X40WFAHKSXPHECZT1: `${NAME##*/}`, `${NAME#…}`, `${NAME%…}`, `${NAME%%…}` and
// `${NAME/…/…}` are text surgery, not filesystem globs — the `*` inside the operator never
// matches a directory entry. The result is one unknown chunk; the `##*/` form (longest
// `…/`-prefix strip) yields a single name that may still be `..`. What decides is the FIXED
// prefix before the expansion: when it is provably unrelated to every protected config dir
// (and, for `##*/`, its parent too — the one name may climb a level), the expansion cannot
// move the path into a config dir.
const SUBST_BASE_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*##\*\/\}$/;
const SUBST_ANY_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?:##?|%%?|\/{1,2})[^}]*\}$/;
function substForm(expr) {
  if (!SUBST_ANY_RE.test(String(expr || ''))) return null;
  return SUBST_BASE_RE.test(expr) ? 'base' : 'chunk';
}
// Judge the fixed prefix `left` (the text before the expansion, up to its path separator).
// true: provably unrelated to every protected config dir. false: provably related. null:
// anything else (relative or expansion-carrying prefix, a wildcard inside it, an unresolvable
// link) — the caller keeps the conservative judgment it used before this rule.
function substPrefixDisjoint(left) {
  const raw = String(left || '').replace(/["'\\]/g, '');
  if (!raw.endsWith('/')) return null;
  if (!(raw.startsWith('/') || raw.startsWith('~') || raw.startsWith('$HOME') || raw.startsWith('${HOME}'))) return null;
  const rest = raw.replace(/^(?:~[^/]*|\$HOME|\$\{HOME\})/, '');
  if (/[$`~[*?]/.test(rest)) return null;
  const p = realOrLexical(expandHomeVars(raw));
  if (isUnresolvedPath(p)) return false;
  const cfgDirs = protectedConfigDirs(protectedHomes());
  const related = (dir) => cfgDirs.some((cfg) => dir === cfg || dir.startsWith(`${cfg}${path.sep}`) || cfg.startsWith(`${dir}${path.sep}`));
  if (related(p)) return false;
  // Any substitution result may climb: `##*/` can be `..`, the other forms may carry `../`.
  if (related(path.dirname(p))) return false;
  return true;
}
// The result of a non-`##*/` substitution may carry `/` and `..`: when the text after the
// expansion can still name the protected dir (`.c*/`, `.claude`), the denial stands.
function substSuffixProtected(right) {
  const r = String(right || '').replace(/["'\\]/g, '');
  for (const seg of r.split('/')) {
    if (!seg) continue;
    if (/[${]/.test(seg)) return true;
    // Without dotglob a bare `*`/`**` never matches a dot-name, so it cannot reach `.claude`;
    // every other pattern (`.c*`, `.[c]laude`, `?claude`, …) keeps the conservative match.
    if ((seg === '*' || seg === '**') && !cmdDotglob) continue;
    const saved = globShellDots;
    globShellDots = false;
    try { if (globSegMatches(seg, '.' + 'claude')) return true; } finally { globShellDots = saved; }
  }
  return false;
}
// 01MAKP7V4X40WFAHKSXPHECZT1: a `##*/` result is one entry name that may be `..` itself. When the
// suffix can still name the protected dir, skipping is only safe when BOTH readings — a plain
// entry name (`*`) and the `..` climb — lexically miss every protected config dir. An unresolved
// prefix keeps the denial (fail closed).
function substBaseMissesConfig(left, right) {
  const cfgDirs = protectedConfigDirs(protectedHomes());
  const clean = (x) => String(x).replace(/["'\\]/g, '');
  for (const value of ['*', '..']) {
    const p = realOrLexical(expandHomeVars(clean(left) + value + clean(right)));
    if (isUnresolvedPath(p)) return false;
    const hit = cfgDirs.some((cfg) => p === cfg || p.startsWith(`${cfg}${path.sep}`) || cfg.startsWith(`${p}${path.sep}`));
    if (hit) return false;
  }
  return true;
}
// A path that BEGINS with an expansion has no fixed prefix: its value anchors anywhere. A later
// PATTERN segment that can name the protected dir keeps the denial (`$P/.c*/…`); so does a
// home-yielding call followed by the protected name (`${os.homedir()}/.claude/…`). A plain
// variable before the literal protected name stays on the literal-path judgment — scripts
// resolve `TARGET="$PWD"`-style roots all over this repo and the literal name alone is what
// the old judgment already read.
const LEADING_EXPANSION_RE = /^["']?(\$\{[^}]{1,80}\}|\$[A-Za-z_][A-Za-z0-9_]*)\//;
function leadingExpansionProtected(text) {
  const m = LEADING_EXPANSION_RE.exec(String(text || ''));
  if (!m) return false;
  if (m[1] === '$HOME' || m[1] === '${HOME}') return false;
  const homeExpr = HOME_EXPR_RE.test(m[1]);
  if (!homeExpr && !/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(m[1]) && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(m[1]) && !substForm(m[1])) return false;
  // Without dotglob a bare `*`/`**` never matches a dot-name — unless the leading variable is one
  // this text assigned the config dir (cfgDirVars): its wildcard then really lists the entries.
  const leadingVar = homeExpr ? null : (/^\$\{?([A-Za-z_][A-Za-z0-9_]*)/.exec(m[1]) || [])[1] || null;
  const cfgVar = Boolean(leadingVar) && (leadingVar === 'CLAUDE_CONFIG_DIR' || cfgDirVars.has(leadingVar));
  for (const seg of String(text).slice(m[0].length).split('/')) {
    if (!seg || /[$`{]/.test(seg)) continue;
    if (!HAS_GLOB.test(seg) && !homeExpr) continue;
    if (seg === '*' || seg === '**') {
      if (cfgVar) return true;
      if (!homeExpr && !cmdDotglob) continue;
    }
    const saved = globShellDots;
    globShellDots = false;
    try { if (globSegMatches(seg, '.' + 'claude')) return true; } finally { globShellDots = saved; }
  }
  return false;
}
function opaqueAdjacentProtected(s) {
  const text = String(s || '');
  if (leadingExpansionProtected(text)) return true;
  if (!text.includes('${')) return false;
  const frags = protectedDirFragments();
  OPAQUE_PARAM_RE.lastIndex = 0;
  let m;
  while ((m = OPAQUE_PARAM_RE.exec(text)) !== null) {
    const left = (text.slice(0, m.index).match(/[^\s]*$/) || [''])[0];
    const right = (text.slice(m.index + m[0].length).match(/^[^\s]*/) || [''])[0];
    const adj = left + '\n' + right;
    const form = substForm(m[0]);
    if (form) {
      const verdict = substPrefixDisjoint(left);
      if (verdict === false) return true;
      if (verdict === true) {
        if (!substSuffixProtected(right)) continue;
        if (form !== 'base') return true;
        // 01MAKP7V4X40WFAHKSXPHECZT1: the base form may still be `..`, and the suffix names the
        // protected dir — skip only when both readings provably miss it, else keep the denial.
        if (!substBaseMissesConfig(left, right)) return true;
        continue;
      }
      // verdict null: unsure — fall through to the original adjacent-expansion tests.
    } else if ((adj.includes('$HOME') || adj.includes('${HOME}') || adj.includes('~')) && !underFixedNonProtectedDir(left, right, m[0])) return true;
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
    // PM 01MB1TWK: ~/.claude-pools holds per-account config dirs (settings and login
    // files); it is protected exactly like ~/.claude.
    for (const name of ['.claude', '.claude-pools']) {
      const lex = path.join(h, name);
      dirs.add(lex);
      dirs.add(realOrLexical(lex));
    }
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
    for (const name of ['.claude', '.claude-pools']) {
      const lex = path.join(h, name);
      if (p === lex || p.startsWith(lex + path.sep)) return h;
      const real = realOrLexical(lex);
      if (real !== lex && (p === real || p.startsWith(real + path.sep))) return h;
    }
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
// A seat whose config dir is a direct child of HOME/.claude-pools may write its own project's memory/ there, as a
// default-config seat may under HOME/.claude. A pool is shared by many seats, so when the session's project is
// known only that one counts: a cd into another repo must not open that repo's memory. Same fixed lexical anchor
// as the default-config write: p arrives resolved, so a planted link only moves it outside.
function ownPoolMemory(p, ownRoot, home) {
  const cfg = seatConfigDir();
  if (isUnresolvedPath(cfg) || path.dirname(cfg) !== realOrLexical(path.join(home, '.claude-pools'))) return false;
  const hash = path.basename(ownRoot);
  const project = process.env.CLAUDE_PROJECT_DIR;
  if (project && path.resolve(project).replace(/[^a-zA-Z0-9]/g, '-') !== hash) return false;
  return isOwnProject(p, path.join(cfg, 'projects', hash, 'memory'));
}
function exceptionAllows(p, ownRoot, isWrite, envMode) {
  const home = realOrLexical(process.env.HOME || require('node:os').homedir());
  if (isWrite) {
    // Write authorization keeps the original default-config boundary: only this seat's
    // HOME/.claude/projects/<hash>/memory may be written, plus the same directory of the seat's own pool
    // (ownPoolMemory). Any other CLAUDE_CONFIG_DIR profile is reads only and stays denied. A non-memory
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
    if (ownPoolMemory(p, ownRoot, home)) return true;
  } else {
    // Credential-named files are never allowed through this exception (pools accounts
    // hold login files beside their projects/ tree).
    if (p.split(path.sep).some((seg) => CRED_NAME.test(seg))) return false;
    // Anchor the own-project allowlist at a FIXED lexical path beneath the seat's resolved config dir:
    // never re-resolve ownRoot, because a symlink planted at projects/<ownHash> would otherwise
    // redirect the allowlist to another project or profile. p arrives already realpath-resolved, so a
    // symlink at the anchor can only move the target outside this fixed prefix — which then fails the
    // prefix check and is denied.
    const ownLex = path.join(seatConfigDir(), 'projects', path.basename(ownRoot));
    if (isOwnProject(p, ownLex)) return true;
    if (ownRoot !== ownLex && isOwnProject(p, ownRoot) && p.endsWith('.jsonl') && cachedStat(p)?.isFile()) return true;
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
    process.stderr.write(`claude-home-read-guard: cannot record drift-md grant: ${e.code || e.name}\n`);
    return false;
  }
  if (!file) return false;
  const line = `${JSON.stringify({ hook: 'claude-home-read-guard', rule: 'drift-md', decision: 'allow', intercepted: false, card: grant.card, answer: grant.answer, at: new Date().toISOString() })}\n`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, line, { mode: 0o600 });
    return true;
  } catch (e) {
    process.stderr.write(`claude-home-read-guard: cannot record drift-md grant: ${e.code || e.name}\n`);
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
  // 01MAHJ9DHE0ZHNA2NJV09P8M1R: baseCwd is the tool call's starting cwd (stamped by bashDecision).
  // Walking up from it keeps the own-project set fixed for the whole command — a cd neither adds
  // another project's roots nor loses the caller's own.
  let cur = path.resolve(payload.baseCwd || payload.cwd || process.cwd());
  const stop = path.resolve(home);
  for (;;) {
    dirs.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur || parent === stop) break;
    cur = parent;
  }
  const roots = new Set();
  for (const dir of dirs) {
    const hash = dir.replace(/[^a-zA-Z0-9]/g, '-');
    const lexical = path.join(cfg, 'projects', hash);
    const resolved = realOrLexical(lexical);
    if (isUnresolvedPath(resolved)) continue;
    roots.add(lexical);
    if (path.basename(resolved) === hash) roots.add(resolved);
  }
  return [...roots];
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
// Account-pool login files. The verdict above this never changes: targetDecision and the glob walk only
// note a login file under a pool, and handle() denies on that note when the verdict was to allow.
const POOL_LOGIN_NAMES = ['.credentials.json', 'oauth-token'];
let poolLoginSeen = null;
let poolRootsCache = null;
function poolRoots() {
  if (poolRootsCache) return poolRootsCache;
  const home = process.env.HOME || require('node:os').homedir();
  const parents = new Set();
  for (const h of [home, ...protectedHomes()]) for (const d of ['.claude-pools', '.claude-profiles']) parents.add(path.join(h, d));
  try { parents.add(path.resolve(require('../scripts/lib/seed-claude-config.js').poolsDir({ env: process.env }))); }
  catch { /* the default parents above still apply */ }
  // `parents` hold one directory per pool; `exact` is a pool itself.
  const exact = process.env.CLAUDE_CONFIG_DIR ? [path.resolve(process.env.CLAUDE_CONFIG_DIR)] : [];
  const both = (list) => [...new Set(list.flatMap((d) => [d, realOrLexical(d)]).filter((d) => !isUnresolvedPath(d)))];
  poolRootsCache = { parents: both([...parents]), exact: both(exact) };
  return poolRootsCache;
}
function isPoolLogin(p) {
  if (!POOL_LOGIN_NAMES.includes(path.basename(p))) return false;
  const { parents, exact } = poolRoots();
  return parents.some((d) => p.startsWith(d + path.sep)) || exact.some((d) => p.startsWith(d + path.sep));
}
// Both the written path and the resolved one: a link into a pool, and a pool name that links elsewhere.
function notePoolLogin(raw, resolvedPath, cwd, home) {
  if (poolLoginSeen) return;
  const written = path.resolve(cwd, expandHomeVars(raw, home));
  for (const p of [written, resolvedPath]) if (!isUnresolvedPath(p) && isPoolLogin(p)) { poolLoginSeen = p; return; }
}
// A wildcard names a login file when it matches one that exists in a pool.
function notePoolGlob(pattern, cwd) {
  if (poolLoginSeen || typeof pattern !== 'string') return;
  const { parents, exact } = poolRoots();
  const list = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
  const pools = [...exact, ...parents.flatMap((d) => list(d).map((n) => path.join(d, n)))];
  const files = pools.flatMap((d) => POOL_LOGIN_NAMES.map((n) => path.join(d, n))).filter((f) => cachedLstat(f));
  if (!files.length) return;
  const savedDots = globShellDots;
  globShellDots = !cmdDotglob;
  try {
    for (const one of expandBashBraces(expandHomeVars(pattern)).list) {
      const segs = path.resolve(cwd, one).split(path.sep);
      const hit = files.find((f) => {
        const want = f.split(path.sep);
        return want.length === segs.length && want.every((w, i) => segs[i] === w || (HAS_GLOB.test(segs[i]) && globSegMatches(segs[i], w)));
      });
      if (hit) { poolLoginSeen = hit; return; }
    }
  } finally { globShellDots = savedDots; }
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
  notePoolLogin(raw, p, payload.cwd || process.cwd(), home);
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
  // Pre-filter (hook-cpu): every rule below needs one of these shapes; a plain
  // command cannot redefine a name, so skip the three regex passes entirely.
  if (!/\(\)|\bfunction\b|\balias\b|BASH_ALIASES|\bhash\s+-\w*p\b/.test(String(command || ''))) return;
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
// Variables the text being judged assigns a protected config dir: an assignment word (`D=…`, with or
// without `export`/`local`/`readonly`/`declare`) whose right side — quotes and backslashes dropped —
// names the config dir, a `for` loop variable whose value list names it, or a re-hand (`E=$D`) from a
// name already here. Cleared with cmdDotglob at the start of each judgment. While a name is here, a
// path-leading expansion of it keeps its bare `*`/`**` segments fail closed (leadingExpansionProtected),
// because the wildcard then really lists the config dir's entries.
const cfgDirVars = new Set();
// Same-command literal assignments (`D=/…`, `export D=/…`, `env D=/…`, a leading `D=/…`)
// collected whole-text like collectCfgDirVars above. Only a value with no expansion or
// substitution is stored; anything else (another variable, command substitution, `+=`, a
// second distinct value) leaves the name unresolved instead of guessing.
const literalVarValues = new Map();
const literalVarAmbiguous = new Set();
const varRhsByName = new Map();
const PROJECT_WORKTREES_RE = new RegExp('(?<=[^\\s/~}]/)\\.' + 'claude/worktrees(?=/|$)', 'g');
function cfgDirVarRefs(rhs) {
  return [...String(rhs).matchAll(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*))/g)].map((m) => m[1] || m[2]);
}
// A project's own `<repo>/.claude/worktrees/...` is not the config dir; `..` could climb out of it, so then nothing is dropped.
function namesCfgDir(value) {
  const v = String(value);
  if (/\bCLAUDE_CONFIG_DIR\b/.test(v)) return true;
  // The seat's own home is not a project: a path right under it keeps its name.
  const underHome = (at) => /\$HOME\/$/.test(v.slice(0, at)) || (process.env.HOME && v.slice(0, at).endsWith(`${process.env.HOME.replace(/\/+$/, '')}/`));
  return (v.includes('..') ? v : v.replace(PROJECT_WORKTREES_RE, (m, at) => (underHome(at) ? m : ''))).includes('.' + 'claude');
}
function collectCfgDirVars(command) {
  const text = String(command || '');
  if (!text.includes('=') && !/\bfor\b/.test(text)) return;
  const clean = (v) => v.replace(/['"\\]/g, '');
  const assigns = [];
  for (const raw of text.split(/[\s;&|()]+/)) {
    const a = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s.exec(clean(raw));
    if (a) assigns.push([a[1], a[2]]);
  }
  // The same assignments as whole shell words: quoted parts with spaces, `$(…)`, `(…)` and what follows them.
  for (const m of text.matchAll(/(?<![A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_]*)\+?=((?:"[^"]*"|'[^']*'|`[^`]*`|\$?\([^)]*\)|\\.|[^\s;&|()"'`\\])+)/g)) assigns.push([m[1], clean(m[2])]);
  // `for D in <list>`: the whole list is one value, so a re-hand (`for E in $D`) is followed like an assignment.
  for (const m of text.matchAll(/\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]*)/g)) assigns.push([m[1], clean(m[2])]);
  // `D=$(echo <dir>)`: the split above cuts the value at the parenthesis, so the substitution text is read whole.
  for (const m of text.matchAll(/(?<![A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_]*)\+?=["']?(?:\$\(|`)([^)`]*)/g)) assigns.push([m[1], clean(m[2])]);
  // `E=$D` re-hands a listed name to a new one; chains (`F=$E`) need the fixpoint.
  let grew = true;
  while (grew) {
    grew = false;
    for (const [n, rhs] of assigns) {
      if (cfgDirVars.has(n)) continue;
      if (namesCfgDir(rhs) || cfgDirVarRefs(rhs).some((v) => cfgDirVars.has(v))) { cfgDirVars.add(n); grew = true; }
    }
  }
}
// Read one complete shell word. Keep spelling for policy checks and expand
// only plain references, recording their names even when no value is known.
function guardWord(s, start = 0, lookup = () => undefined) {
  let i = start, quote = '', value = '', uncertain = false;
  const names = [], unknown = [];
  while (i < s.length) {
    const c = s[i];
    if (!quote && ' \t\n;&|<>'.includes(c)) break;
    if ((!quote && c === '(') || (quote !== "'" && s.startsWith('$(', i))) {
      uncertain = true;
      i = readBalanced(s, i + Number(c === '$'), '(', ')');
      continue;
    }
    if (!quote && c === ')') break;
    if (!quote && '{}*?[]'.includes(c)) uncertain = true;
    i++;
    if (c === quote) { quote = ''; continue; }
    if (quote === "'") { value += c; continue; }
    if (!quote && (c === '"' || c === "'")) { quote = c; continue; }
    if (c === '\\') {
      if (i === s.length) return null;
      const next = s[i++];
      if (next === '\n') continue;
      if (quote && !'"$`\\'.includes(next)) value += '\\';
      value += next;
      continue;
    }
    if (c === '`') {
      uncertain = true;
      while (i < s.length && s[i] !== '`') i += s[i] === '\\' ? 2 : 1;
      if (i < s.length) i++;
      continue;
    }
    if (c !== '$') { value += c; continue; }
    const brace = s[i] === '{';
    if (brace) i++;
    const begin = i;
    while (i < s.length && /[A-Za-z0-9_]/.test(s[i])) i++;
    const name = s.slice(begin, i);
    if (brace && s[i] !== '}') {
      uncertain = true;
      i = readBalanced(s, begin - 1, '{', '}');
      continue;
    }
    if (brace) i++;
    if (!name || /[0-9]/.test(name[0])) { uncertain = true; continue; }
    names.push(name);
    const replacement = lookup(name);
    if (replacement === undefined) unknown.push(name);
    else value += replacement;
  }
  if (quote || i === start) return null;
  return { raw: s.slice(start, i), end: i, value, names, unknown, uncertain };
}

// Only recognize output operators at token boundaries. Any unsupported
// syntax leaves the command to the ordinary script scan.
function guardTokens(s, lookup) {
  const tokens = [];
  // splitCommandsWithSeps may leave the two ends of a subshell in
  // separate statements. Keep the closing delimiter out of the last word.
  let i = s.startsWith('(') ? 1 : 0;
  let closed = false;
  while (i < s.length) {
    if (' \t'.includes(s[i])) { i++; continue; }
    const op = ['2>&1', '&>', '1>', '2>', '>'].find(o => s.startsWith(o, i));
    if (op === '2>&1') {
      tokens.push({ op });
      i += op.length;
    } else {
      if (op) {
        i += op.length;
        while (s[i] === ' ' || s[i] === '\t') i++;
      }
      const word = guardWord(s, i, lookup);
      if (!word || word.uncertain || word.unknown.length) return null;
      tokens.push(op ? { op, target: word } : word);
      i = word.end;
    }
    if (s[i] === ')' && !closed) { closed = true; i++; }
    if (i < s.length && !' \t'.includes(s[i])) return null;
  }
  return tokens;
}
function collectLiteralVarValues(command) {
  const text = String(command || '');
  if (!text.includes('=')) return;
  const re = /(?<![A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_]*)(\+?)=/g;
  for (const m of text.matchAll(re)) {
    const [, name, append] = m;
    const start = m.index + m[0].length;
    const word = guardWord(text, start);
    const raw = word ? word.raw : ' \t\n;&|<>'.includes(text[start] || '') ? '' : text.slice(start);
    if (!varRhsByName.has(name)) varRhsByName.set(name, []);
    const rhs = raw.replace(/['"\\]/g, '');
    varRhsByName.get(name).push({ rhs, refs: cfgDirVarRefs(rhs) });
    const value = word?.value;
    if (append || !value || word.uncertain || word.names.length || /[$`;\s|&()<>]/.test(value)) {
      literalVarAmbiguous.add(name);
      continue;
    }
    if (literalVarValues.has(name) && literalVarValues.get(name) !== value) literalVarAmbiguous.add(name);
    else literalVarValues.set(name, value);
  }
}
// Substitute plain `$NAME` / `${NAME}` references in one argument from the literal
// assignments collected for this command. Returns null when the argument holds no
// reference, { value, substituted } when every reference resolved, or
// { unresolved: true, names } when any reference is ambiguous or not literally known.
function substituteLiteralVar(arg) {
  const s = String(arg || '');
  if (!s.includes('$')) return null;
  const word = guardWord(s, 0, name => literalVarAmbiguous.has(name) ? undefined : literalVarValues.get(name));
  if (!word || word.uncertain || word.end !== s.length) return { unresolved: true, names: cfgDirVarRefs(s) };
  if (!word.names.length) return null;
  if (word.unknown.length) return { unresolved: true, names: word.names };
  return { value: word.value, substituted: true };
}
function unresolvedVarMentionsCfg(sub, cwd) {
  if (!sub || !sub.unresolved) return false;
  // Only the value the variable was assigned (following one level of re-hands) can
  // name a protected dir; a `.claude` fragment elsewhere in the segment is a
  // project-local path, not evidence about this variable.
  const seen = new Set(); const stack = [...sub.names];
  while (stack.length) {
    const n = stack.pop();
    if (seen.has(n)) continue; seen.add(n);
    for (const { rhs, refs } of varRhsByName.get(n) || []) {
      if (namesCfgDir(rhs)) {
        // A project-relative config default can feed script data. Still follow the override.
        const fallback = /^\$\{(\w+):-([.]claude\/[\w-]+[.]md)\}$/.exec(rhs);
        if (!fallback || fallback[1] === 'CLAUDE_CONFIG_DIR'
          || configRoot(realOrLexical(fallback[2], cwd), protectedHomes())) return true;
      }
      for (const ref of refs) if (!seen.has(ref)) stack.push(ref);
    }
  }
  return false;
}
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
  // Pre-filter (hook-cpu): groups only open on `{` or `(`.
  if (!/[{(]/.test(String(src || ''))) return [];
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
  fgrep: { value: { e: 'pattern', regexp: 'pattern', f: 'pattern-path', file: 'pattern-path', g: 'glob', glob: 'glob', include: 'glob', exclude: 'glob', 'exclude-dir': 'glob', m: 'value', A: 'value', B: 'value', C: 'value', 'max-count': 'value', 'after-context': 'value', 'before-context': 'value', context: 'value' } },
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
  notePoolGlob(pattern, root);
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
  // A newline that is only leading or trailing whitespace (a quoted path can end
  // with one) is not a script body. Trim it, then judge the path. An interior
  // newline is still a multiline script body, not a filesystem glob.
  const pat = expandHomeVars(pattern || '', targetOpts?.home || null).trim();
  if (!pat) return false;
  if (/[\n\r]/.test(pat)) return false;
  // 01MAKP7V4X40WFAHKSXPHECZT1: a `##*/` result is one entry name of any spelling — the walk must
  // match it like `*` (symlinks resolved) instead of treating the `${...}` text as a literal name,
  // and it may BE `..`, which `*` never matches. Judge every substitution combination; past 4
  // expansions the combinations are not enumerable here and the walk fails closed.
  const variants = substBaseVariants(pat);
  if (variants === null) return true;
  return variants.some((v) => globReachesConfigOnePat(v, root, homes, payload, targetOpts));
}
const SUBST_BASE_GLOBAL_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*##\*\/\}/g;
// One candidate per substitution combination: each `${N##*/}` reads as `*` (any entry), plus the
// `..` reading when it fills a whole path segment (path ends or slashes on both sides). A result
// glued into a larger segment (`${N##*/}.json`) is a plain name, never a climb.
function substBaseVariants(pat) {
  const marks = [];
  SUBST_BASE_GLOBAL_RE.lastIndex = 0;
  let m;
  while ((m = SUBST_BASE_GLOBAL_RE.exec(pat)) !== null) {
    const at = m.index;
    const end = at + m[0].length;
    const wholeSeg = (at === 0 || pat[at - 1] === '/') && (end === pat.length || pat[end] === '/');
    marks.push({ at, end, wholeSeg });
  }
  if (!marks.length) return [pat];
  if (marks.length > 4) return null;
  const out = [];
  for (let mask = 0; mask < (1 << marks.length); mask++) {
    let s = '';
    let pos = 0;
    for (let i = 0; i < marks.length; i++) {
      s += pat.slice(pos, marks[i].at) + (marks[i].wholeSeg && (mask & (1 << i)) ? '..' : '*');
      pos = marks[i].end;
    }
    out.push(s + pat.slice(pos));
  }
  return out;
}
function disjointSafeGlob(cur, rest, inProtected, matchLeaf, deadline, depth = 0) {
  if (Date.now() >= deadline || depth > GLOB_EXPAND_MAX_DEPTH) return true;
  if (!rest.length) return matchLeaf(cur);
  const seg = rest[0];
  const tail = rest.slice(1);
  if (!HAS_GLOB.test(seg)) {
    const next = cur === '/' ? `/${seg}` : `${cur}/${seg}`;
    let st = null;
    try { st = fs.lstatSync(next, { throwIfNoEntry: false }) || null; } catch (e) { if (e && (e.code === 'EACCES' || e.code === 'EPERM')) return false; return true; }
    if (st && st.isSymbolicLink()) {
      let real;
      try { real = fs.realpathSync(next); } catch { return true; }
      if (inProtected(real)) return true;
      if (!tail.length) return matchLeaf(real);
      return disjointSafeGlob(real, tail, inProtected, matchLeaf, deadline, depth + 1);
    }
    if (!tail.length) return matchLeaf(next);
    if (inProtected(next)) return true;
    if (st && st.isFile()) return false;
    return disjointSafeGlob(next, tail, inProtected, matchLeaf, deadline, depth + 1);
  }
  let ents;
  try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { return false; }
  for (const ent of ents) {
    if (Date.now() >= deadline) return true;
    if (!globSegMatches(seg, ent.name)) continue;
    let st = null;
    try { st = fs.lstatSync(cur === '/' ? `/${ent.name}` : `${cur}/${ent.name}`); } catch { continue; }
    if (st.isSymbolicLink()) {
      let real;
      try { real = fs.realpathSync(cur === '/' ? `/${ent.name}` : `${cur}/${ent.name}`); } catch { return true; }
      if (inProtected(real)) return true;
      if (!tail.length) { if (matchLeaf(real)) return true; continue; }
      if (disjointSafeGlob(real, tail, inProtected, matchLeaf, deadline, depth + 1)) return true;
      continue;
    }
    const next = cur === '/' ? `/${ent.name}` : `${cur}/${ent.name}`;
    if (tail.length && st.isFile()) continue;
    if (!tail.length) { if (matchLeaf(next)) return true; continue; }
    if (inProtected(next)) return true;
    if (disjointSafeGlob(next, tail, inProtected, matchLeaf, deadline, depth + 1)) return true;
  }
  return false;
}
function globReachesConfigOnePat(pat, root, homes, payload = null, targetOpts = undefined) {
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
  // Disjoint fixed prefix: a literal directory neither inside a config dir nor an
  // ancestor of one. Walk only the pattern's own entries, resolving every symlink;
  // an unreadable subdir yields no expandable entries for the judged command too,
  // so it is a miss here, while a symlink into a config dir is still a hit.
  if (!targetOpts?.write && !descend && rest.some((s) => HAS_GLOB.test(s)) && !rest.includes('**') && !rest.includes('..')
    && !rest.some((s) => /[$`\\"']|\{|\}/.test(s)) && !segs.slice(0, k).some((s) => /[$`\\"']|\{|\}/.test(s))
    && !isCfgAncestor(cur) && !configRoot(cur, homes, cfgDirs) && homes.some((h) => cur.startsWith(`${h}/`))) {
    const st = cachedStat(cur);
    if (st && st.isDirectory()) { return disjointSafeGlob(cur, rest, inProtected, matchLeaf, targetOpts?.deadline ?? (Date.now() + GLOB_EXPAND_TIMEOUT_MS)); }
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
      // 01MAHJ9DHE0ZHNA2NJV09P8M1R 誤擋三收緊: the start-hit exemption in globWildReaches holds
      // only at depth 0, for a single precise segment, when the start is a strict parent of a
      // protected config dir that really exists — never a config dir itself, nor inside one.
      // (The homes root itself carries only a phantom lexical <root>/.claude entry; a parent of
      // that kind is not the seat home the exemption serves.) Judged on the existing protection
      // list through the existing configRoot and cachedStat, without new path matching.
      inCfgDir: (p) => Boolean(configRoot(p, homes, cfgDirs)),
      // 01MB2472W6: an account home counts even when its default config dir is absent or a dangling link
      // (a recursive read of `~/.tmux*` on such a seat was denied). A homes root is excluded: it holds homes.
      cfgStrictParent: (p) => cfgDirs.some((cfg) => {
        if (path.dirname(cfg) !== p) return false;
        const st = cachedStat(cfg);
        return Boolean(st && st.isDirectory());
      }) || (homes.includes(p) && !homes.some((h) => h.startsWith(`${p}/`))),
      // 01MAKP7V4X40WFAHKSXPHECZT1: the protected names a following pattern segment could hit.
      cfgNamesAt: makeCfgNamesAt(cfgDirs),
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
// 01MAKP7V4X40WFAHKSXPHECZT1: the protected names a pattern segment could hit at `dir`'s level —
// the standard config-dir name, plus the next segment of every protected config dir under `dir`.
function makeCfgNamesAt(cfgDirs) {
  return (dir) => {
    const names = new Set(['.claude']);
    if (typeof dir === 'string' && dir) {
      const prefix = dir.endsWith('/') ? dir : `${dir}/`;
      for (const cfg of cfgDirs) {
        if (!cfg.startsWith(prefix)) continue;
        const first = cfg.slice(prefix.length).split('/')[0];
        if (first) names.add(first);
      }
    }
    return names;
  };
}
// 01MAKP7V4X40WFAHKSXPHECZT1: a segment the existing matcher can decide exactly — literals plus
// `*`/`?`. `**`, braces, character classes, variables, quotes/backslashes and extglob stay
// imprecise and keep the fail-closed denial.
function preciseGlobSeg(seg) {
  return typeof seg === 'string' && seg !== '' && !seg.includes('**') && /^[A-Za-z0-9._?*+@%=:,~-]+$/.test(seg);
}
// 01MAKP7V4X40WFAHKSXPHECZT1: true when `seg` cannot name a protected config dir at `dir`'s level.
// Judged with the existing globSegMatches on its permissive side (dots allowed, as dotglob could
// be): a bare `*` or `?…` keeps failing closed against `.claude`, while `abc-win.*` provably
// misses it and the unreadable dir may be treated as empty.
function segMissesCfgNames(seg, dir, budget) {
  if (!budget.cfgNamesAt) return false;
  const saved = globShellDots;
  globShellDots = false;
  try {
    for (const name of budget.cfgNamesAt(dir)) if (globSegMatches(seg, name)) return false;
  } finally { globShellDots = saved; }
  return true;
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
function readGlobEntries(dir, budget, matchSeg, nextSeg) {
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
    // 01MAKP7V4X40WFAHKSXPHECZT1: a config-dir ANCESTOR the uid cannot list (/root for a normal
    // account) stays fail closed only while the very next pattern segment could still name the
    // config dir there. A segment that provably misses every protected name at this level
    // (`abc-win.*` cannot match `.claude`) makes the unreadable listing protection-preserving
    // empty; `**`, braces, classes and variables stay imprecise and keep the null.
    // 第二輪修正：這條只用在 `/` 和 `/home` 以外的目錄；`/`、`/home` 讀不到維持固定擋。
    else if (e && (e.code === 'EACCES' || e.code === 'EPERM') && scandirFailureOn(dir, e)
      && ((budget.unrelatedDir && budget.unrelatedDir(dir))
        || (dir !== '/' && dir !== '/home' && nextSeg !== undefined && preciseGlobSeg(nextSeg) && segMissesCfgNames(nextSeg, dir, budget)))) ents = [];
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
// 01MAHJ9DHE0ZHNA2NJV09P8M1R 誤擋二: the lstat of `p` failed with EACCES/EPERM, so some
// ancestor along the way is not searchable by this uid. lstat does not need any permission
// on `p` itself, so with every proper prefix of the failing component stat-able, the missing
// search bit sits on the DEEPEST stat-able prefix — that prefix is the unreadable layer.
// A vanished path, an error code that is not EACCES/EPERM, or a path that is fully
// stat-able now (the error no longer holds) makes the layer unjudgeable: return null.
// 收緊: a layer this uid OWNS is no proof at all — the judged command can chmod it back open
// in the same line and read through it. The layer is realpath'd and stat'd first; an error,
// a vanished layer or a self-owned layer returns null (fail closed), and only a layer owned
// by another user is returned — as the RESOLVED path, which is what the caller then judges
// with unrelatedDir.
function unreadableLayer(p) {
  let cur = '';
  let deepest = null;
  for (const seg of p.split('/')) {
    if (!seg) continue;
    cur = cur === '/' ? `/${seg}` : `${cur}/${seg}`;
    let st;
    try { st = fs.lstatSync(cur, { throwIfNoEntry: false }) || null; }
    catch (e) {
      if (!(e && (e.code === 'EACCES' || e.code === 'EPERM'))) return null;
      return otherOwnedLayer(deepest);
    }
    if (!st) return null;
    deepest = cur;
  }
  return null;
}
function otherOwnedLayer(layer) {
  if (!layer) return null;
  let real;
  let st;
  try { real = fs.realpathSync(layer); st = fs.statSync(real, { throwIfNoEntry: false }); }
  catch { return null; }
  if (!st) return null;
  if (typeof process.geteuid === 'function' && st.uid === process.geteuid()) return null;
  return real;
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
      if (e && (e.code === 'EACCES' || e.code === 'EPERM')) {
        // 01MAHJ9DHE0ZHNA2NJV09P8M1R 誤擋二: the command runs as this same uid, so a subtree
        // its parent dir cannot search is invisible to it too — no expandable entry, no
        // reachable symlink. When the unreadable layer is provably unrelated to every
        // protected config dir, the literal tail (no `..`, no glob, per its caller) can hit
        // nothing: treat it as a miss. The layer being a config dir, a config-dir ancestor,
        // or anything unjudgeable keeps the fail-closed hit.
        const layer = unreadableLayer(next);
        if (layer && budget.unrelatedDir && budget.unrelatedDir(layer)) return false;
        return true;
      }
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
  // 01MAHJ9DHE0ZHNA2NJV09P8M1R 誤擋三: `du -sh ~/.fleet*` used to hit on the START (the
  // protected home) before any name was compared, although a single pattern segment that
  // provably cannot name a protected entry (`preciseGlobSeg` + `segMissesCfgNames`) can
  // only ever match what is listed below. In exactly that shape the start is not a hit and
  // the matched entries are judged one by one as before; two or more segments, imprecise
  // segments (braces, classes, variables) and a segment that could name a protected entry
  // keep the start hit.
  // 收緊: the exemption also requires depth 0 and a start that is a strict parent of a
  // protected config dir — the start itself must not be a config dir or sit inside one
  // (`cat a?` with cwd in the config dir matches protected entries directly), and a mere
  // config-dir ANCESTOR higher up (a homes root) keeps the fail-closed start hit.
  if (budget.descend && !(budget.homeToolDirs && depth === 0) && inProtected(cur)) {
    const strictParent = depth === 0 && !budget.inCfgDir(cur) && budget.cfgStrictParent(cur);
    const singleProvablyMiss = strictParent && rest.length === 1 && preciseGlobSeg(rest[0]) && segMissesCfgNames(rest[0], cur, budget);
    if (!singleProvablyMiss) return true;
  }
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
  // 01MAKP7V4X40WFAHKSXPHECZT1: the segment being matched (`seg`) also rides along as nextSeg so an
  // EACCES on `cur` itself can be judged against it; the `**` call site above passes none and keeps
  // the fail-closed null.
  const ents = readGlobEntries(cur, budget, tail.length === 0 ? seg : null, seg);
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
  if (isUnresolvedPath(resolved)) return null;
  // A home that does not exist on disk cannot be judged as outside the protected homes.
  try { if (!fs.statSync(resolved).isDirectory()) return null; } catch { return null; }
  return resolved;
}
function unwrapCommand(ws, depth = 0) {
  let i = 0;
  let homeOverride = null;
  let cfgCleared = null; // null: untouched, true: removed or emptied, false: set to a value
  const recordAssign = (tok) => {
    const eq = tok.indexOf('=');
    if (tok.slice(0, eq) === 'HOME') homeOverride = tok.slice(eq + 1);
    if (tok.slice(0, eq) === 'CLAUDE_CONFIG_DIR') cfgCleared = tok.slice(eq + 1) === '';
  };
  while (i < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) recordAssign(ws[i++]);
  let cmd = path.basename(ws[i] || '');
  while (['env','timeout','nice','nohup','setsid','command','xargs','sudo'].includes(cmd)) {
    const wrapper = cmd; i++;
    if (wrapper === 'env') {
      while (i < ws.length && ws[i].startsWith('-')) {
        const opt = ws[i++];
        if (opt === '--') break;
        if (opt === '-i' || opt === '--ignore-environment' || opt === '-') { homeOverride = null; cfgCleared = true; }
        else if (opt === '-u' || opt === '--unset') { if (ws[i] === 'HOME') homeOverride = null; if (ws[i] === 'CLAUDE_CONFIG_DIR') cfgCleared = true; i++; }
        else if (opt.startsWith('--unset=')) { if (opt.slice(8) === 'HOME') homeOverride = null; if (opt.slice(8) === 'CLAUDE_CONFIG_DIR') cfgCleared = true; }
        else if (opt.startsWith('-u') && opt.length > 2) { if (opt.slice(2) === 'HOME') homeOverride = null; if (opt.slice(2) === 'CLAUDE_CONFIG_DIR') cfgCleared = true; }
        else if (opt === '-C' || opt === '--chdir') i++;
      }
      while (i < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) recordAssign(ws[i++]);
    } else if (wrapper === 'setsid') {
      let next = i;
      while (ws[next]?.startsWith('-') && ['-c','--ctty','-f','--fork','-w','--wait'].includes(ws[next])) next++;
      if (ws[next] === '--') next++;
      else if (ws[next]?.startsWith('-')) { i--; break; }
      i = next;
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
  return { cmd, args: ws.slice(i + 1), raw: ws[i], depth, commandIndex: i, homeOverride, cfgCleared };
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
// 01MAKP7V4X40WFAHKSXPHECZT1：maskJsComments 的 Python 版。`#` 註解（含第一行 #!）與「單獨成句的
// 字串」（docstring）不會開任何檔，先拿掉再抽路徑候選。看不懂的就整份不處理、回傳原文：字串沒有結束、
// 括號對不上，或內文出現 __doc__、getdoc、inspect、__file__、tokenize、ast.、exec(、eval(、compile(、
// runpy——這些會把字串當資料用，原文照判才不會放過真的要讀的路徑。
// 01MAKP7V4X40WFAHKSXPHECZT1 第二輪：整份不處理（回原文）的字樣收窄成 pyBail()。真實程式的
// dirname(abspath(__file__))、argparse 的 description=__doc__、re.compile( 不再整份排除。
// 同單修正：doctest／pydoc／linecache、globals(／vars(／locals(、__dict__／__loader__／__spec__，
// 以及不屬固定寫法的 sys.argv[0]，都代表說明文字會被執行或被當資料、路徑用，整份照原文判。
// sys.argv[0] 只放印用法與 argparse 的 prog= 固定寫法；sys.argv[1]、sys.argv[1:] 不受影響。
// sys.argv[0]：每一處都要是固定寫法。那一行是 print(、sys.exit(、sys.stderr.write(、
// sys.stdout.write(、raise SystemExit(，而且同一行沒有 open、read_text、read_bytes、Path(；
// 或是 prog=sys.argv[0]、prog=os.path.basename(sys.argv[0])。先存進變數再到別行開檔
// （p = sys.argv[0]）不算——有任何一處不是，整份照原文判。
function pyArgv0Covered(src) {
  const argv0 = /\bsys\.argv\s*\[\s*0\s*\]/g;
  const printLine = /^(?:print|sys\.exit|sys\.stderr\.write|sys\.stdout\.write|raise\s+SystemExit)\s*\(/;
  const lineBad = /open|read_text|read_bytes|Path\(/;
  const progForm = /\bprog\s*=\s*(?:(?:os\.path\.)?basename\s*\(\s*)?sys\.argv\s*\[\s*0\s*\]/g;
  const total = (src.match(argv0) || []).length;
  if (total === 0) return true;
  let n = 0;
  for (const line of src.split('\n')) {
    const inLine = (line.match(argv0) || []).length;
    if (!inLine) continue;
    if (printLine.test(line.trim()) && !lineBad.test(line)) { n += inLine; continue; }
    argv0.lastIndex = 0;
    n += [...line.matchAll(progForm)].length;
  }
  return n >= total;
}
function pyBail(src) {
  if (/\b(?:getdoc|tokenize|runpy)\b|\bast\.|\b(?:exec|eval)\s*\(/.test(src)) return true;
  // re.compile(、regex.compile( 不算；其他 compile( 照舊算。
  if (/(?<!\b(?:re|regex)\.)\bcompile\s*\(/.test(src)) return true;
  // inspect 只在 import inspect、from inspect、inspect. 時算；字串或註解裡的 docker inspect 不算。
  if (/\b(?:import|from)\s+inspect\b|\binspect\s*\.(?=[A-Za-z_])/.test(src)) return true;
  // 說明文字會被執行或當資料用的字樣：doctest／pydoc／linecache（整個字），globals(／vars(／
  // locals(（括號前可有空白），與 __dict__／__loader__／__spec__。
  if (/\b(?:doctest|pydoc|linecache)\b/.test(src)) return true;
  if (/\b(?:globals|vars|locals)\s*\(|__dict__|__loader__|__spec__/.test(src)) return true;
  if (!pyArgv0Covered(src)) return true;
  // __file__：每一處都要是取得程式位置的固定寫法（os.path. 可省、Path 前可有 pathlib.），
  // __doc__：每一處都要是印說明或當 argparse 文字的固定寫法（後面可接 .strip()、.split(...)[0]、
  // .splitlines()[0]）。有任何一處不是，字串就被當資料用，整份不處理。
  const fileForms = [
    /(?:os\.path\.)?dirname\(\s*__file__\s*\)/g,
    /(?:os\.path\.)?dirname\(\s*(?:os\.path\.)?(?:abspath|realpath)\(\s*__file__\s*\)\s*\)/g,
    /(?:os\.path\.)?basename\(\s*__file__\s*\)/g,
    /(?:pathlib\.)?Path\(\s*__file__\s*\)\.parent/g,
    /(?:pathlib\.)?Path\(\s*__file__\s*\)\.resolve\(\)\.parent/g,
  ];
  const tail = '(?:\\.(?:strip\\(\\)|split\\([^()\\n]*\\)\\[0\\]|splitlines\\(\\)\\[0\\]))*';
  const docForms = [
    new RegExp(`print\\s*\\(\\s*__doc__${tail}\\s*\\)`, 'g'),
    new RegExp(`sys\\.stdout\\.write\\s*\\(\\s*__doc__${tail}\\s*\\)`, 'g'),
    new RegExp(`sys\\.stderr\\.write\\s*\\(\\s*__doc__${tail}\\s*\\)`, 'g'),
    new RegExp(`(?:description|epilog|usage)\\s*=\\s*__doc__${tail}`, 'g'),
  ];
  const covered = (word, forms) => {
    const total = src.split(word).length - 1;
    if (total === 0) return true;
    let n = 0;
    for (const form of forms) { const m = src.match(form); if (m) n += m.length; }
    return n >= total;
  };
  return !(covered('__file__', fileForms) && covered('__doc__', docForms));
}
function maskPyComments(text) {
  const src = String(text);
  if (pyBail(src)) return src;
  // 單獨的 \r（後面不是 \n）：Python 當行界、這裡當空白，行界判不準，整份照原文判。
  if (/\r(?!\n)/.test(src)) return src;
  // 前兩行有編碼宣告而且不是 utf-8、utf8、ascii、latin-1：讀進來的字元和 Python 看到的不一樣，整份照原文判。
  const enc = /coding[:=]\s*([-A-Za-z0-9_.]+)/.exec(src.split('\n', 2).join('\n'));
  if (enc && !/^(?:utf-?8|ascii|latin-1)$/i.test(enc[1])) return src;
  let out = '';
  let i = 0;
  let depth = 0;
  let cont = false; // 這一行是用上一行行尾的反斜線接續的
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') { out += c; cont = false; i += 1; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { out += c; i += 1; continue; }
    if (c === '#') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
    if (c === '\\' && i + 1 < src.length) {
      out += c + src[i + 1];
      if (src[i + 1] === '\n') cont = true;
      i += 2;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') { depth += 1; out += c; i += 1; continue; }
    if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return src;
      depth -= 1; out += c; i += 1; continue;
    }
    if (c === '\'' || c === '"') {
      // 前綴認 r/R/u/U/f/F/b/B/t/T（含 rb、fr 這種組合）；緊貼在前面的若是識別字（abc"…"）就不是字串開頭。
      let p = i;
      while (p > 0 && /[rRuUfFbBtT]/.test(src[p - 1])) p -= 1;
      if (p > 0 && /[A-Za-z0-9_]/.test(src[p - 1])) { out += c; i += 1; continue; }
      const prefix = src.slice(p, i);
      // f／b／t 前綴的字串會執行或是位元組資料，不可當說明文字拿掉，照原樣留下（第二輪修正 1）。
      const executes = /[fFbBtT]/.test(prefix);
      const q = c;
      const q3 = q + q + q;
      const triple = src.startsWith(q3, i);
      let end = triple ? i + 3 : i + 1;
      let newlines = 0;
      let braces = 0; // f／t 前綴：{ 記 1、} 記 -1，掃完不是 0 就是切法和 Python 對不上
      for (;;) {
        if (end >= src.length) return src; // 字串沒有結束：整份照原文判
        if (src[end] === '\\') {
          if (end + 1 >= src.length) return src;
          if (src[end + 1] === '\n') newlines += 1;
          end += 2;
          continue;
        }
        if (src[end] === q && (!triple || src.startsWith(q3, end))) break;
        if (src[end] === '\n') {
          // 非三引號字串裡有沒有跳脫的換行：切法和 Python 對不上，整份照原文判（第二輪修正 2）。
          if (!triple) return src;
          newlines += 1;
          end += 1;
          continue;
        }
        if (src[end] === '{') braces += 1;
        else if (src[end] === '}') braces -= 1;
        end += 1;
      }
      // f／t 前綴而內容 { 和 } 個數不相等（Python 3.12 允許 f 字串裡再用同一種引號，
      // 這裡的切法就會切錯、把後面的程式當註解），整份照原文判（第二輪修正 2）。
      if (/[fFtT]/.test(prefix) && braces !== 0) return src;
      const afterEnd = triple ? end + 3 : end + 1;
      let eol = src.indexOf('\n', afterEnd);
      if (eol < 0) eol = src.length;
      // 單獨成句：開頭之前這一行只有空白、不在括號裡、不是反斜線接續，結束之後到行尾只有空白或註解。
      let b = p - 1;
      while (b >= 0 && (src[b] === ' ' || src[b] === '\t' || src[b] === '\r')) b -= 1;
      const atLineStart = b < 0 || src[b] === '\n';
      if (!executes && atLineStart && depth === 0 && !cont && /^[ \t\r]*(?:#.*)?$/.test(src.slice(afterEnd, eol))) {
        out += '""';
        for (let k = 0; k < newlines; k += 1) out += '\n';
      } else {
        out += src.slice(i, afterEnd);
      }
      i = afterEnd;
      continue;
    }
    out += c;
    i += 1;
  }
  if (depth !== 0) return src; // 括號對不上：整份照原文判
  return out;
}
// 01MAKP7V4X40WFAHKSXPHECZT1: the leading-name quantifier used to be unbounded (`[A-Za-z0-9._+-]*`),
// so at every start position inside a long alnum run the scan re-backtracked the whole remaining run —
// time grew with the square of the content length (64 KB ≈ 4 s, 256 KB > 1 min: over the hook limit).
// `{0,255}` bounds the backtrack at one filename segment (a segment cannot exceed 255 bytes), so the
// scan is linear and every segment ≤ 255 chars extracts identically; the only divergence is a single
// >255-char segment directly before a `/`. `ure` stays overridable via options so the test suite can
// pin the legacy pattern as the candidate-set oracle (it must be a /g regex; lastIndex resets below).
const PATH_SCAN_URE = /(?:~[A-Za-z0-9_-]*|\$\{HOME\}|\$HOME(?![A-Za-z0-9_])|\.{1,2}|[A-Za-z0-9._+-]{0,255})\/[^\s'"\`;|&()<>\\,]+|~[A-Za-z0-9_-]*|\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g;
function extractPathCandidates(text, { jsComments = false, masked = false, ure = PATH_SCAN_URE } = {}) {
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
  ure.lastIndex = 0;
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
// guardm2 退件：不對 print 形狀的呼叫做任何遮蔽——console.log／print 可能被改指到讀寫函式
//（console.log = fs.writeFileSync、print = open），印出來的字面字串照樣是路徑候選，照舊版判。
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
const GREP_PROGRAMS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
function scanShellTokens(src) {
  const out = []; let i = 0;
  while (i < src.length) {
    if (/\s/.test(src[i])) { i++; continue; }
    const start = i; let q = ''; let escaped = false;
    while (i < src.length) {
      const c = src[i];
      if (escaped) { escaped = false; i++; continue; }
      if (c === '\\' && q !== "'") { escaped = true; i++; continue; }
      if (q) { if (c === q) q = ''; i++; continue; }
      if (c === "'" || c === '"') { q = c; i++; continue; }
      if (/\s/.test(c)) break;
      i++;
    }
    if (q) return null;
    out.push({ start, end: i, raw: src.slice(start, i) });
  }
  return out;
}
function decodeShellToken(raw) {
  let out = ''; let q = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (q === "'") { if (c === "'") q = ''; else out += c; continue; }
    if (c === '\\' && i + 1 < raw.length) { out += raw[++i]; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    out += c;
  }
  return out;
}
function grepNameRedefined(text, name) {
  if (typeof commandRedefined === 'function' && commandRedefined(name)) return true;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s;|&(){}])${esc}\\s*\\(\\)|\\bfunction\\s+${esc}\\b|\\balias\\s+${esc}\\s*[= ]`).test(text);
}
function grepPatternTokenOk(raw) {
  if (/^'[^'\n]*'$/.test(raw)) return true;
  if (/^"[^"\n]*"$/.test(raw)) return !/[$`\\]/.test(raw.slice(1, -1));
  return !/[$`\\'"]/.test(raw);
}
function grepPatternSpans(segment, wholeText) {
  const tokens = scanShellTokens(segment);
  if (!tokens || !tokens.length) return [];
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(decodeShellToken(tokens[idx].raw))) idx++;
  if (idx >= tokens.length) return [];
  const name = path.basename(decodeShellToken(tokens[idx].raw));
  if (!GREP_PROGRAMS.has(name) || grepNameRedefined(wholeText, name)) return [];
  const args = tokens.slice(idx + 1);
  const decoded = args.map((t) => decodeShellToken(t.raw));
  const table = OPERAND_OPTIONS[name];
  const takesValue = (kind) => kind === 'pattern' || kind === 'pattern-path' || kind === 'glob' || kind === 'value';
  // First pass: does any option supply the pattern (or rg --files, which has none)?
  let hasPatternOption = name === 'rg' && decoded.some((a) => a === '--files' || a === '--type-list' || a.startsWith('--files='));
  if (table) {
    let endOptions = false;
    for (let i = 0; i < decoded.length; i++) {
      const arg = decoded[i];
      if (!endOptions && arg === '--') { endOptions = true; continue; }
      if (!endOptions && arg.startsWith('--')) {
        const eq = arg.indexOf('='); const kind = table.value[arg.slice(2, eq < 0 ? undefined : eq)];
        if (kind) { if (kind === 'pattern' || kind === 'pattern-path') hasPatternOption = true; if (eq < 0 && takesValue(kind)) i++; }
        continue;
      }
      if (!endOptions && /^-[^-]/.test(arg)) {
        for (let n = 1; n < arg.length; n++) {
          const kind = table.value[arg[n]];
          if (kind && takesValue(kind)) { if (kind === 'pattern' || kind === 'pattern-path') hasPatternOption = true; if (!arg.slice(n + 1)) i++; break; }
        }
      }
    }
  }
  const spans = [];
  let firstNonOption = true; let endOptions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = decoded[i]; const tok = args[i];
    if (!endOptions && arg === '--') { endOptions = true; continue; }
    if (!endOptions && table && arg.startsWith('--')) {
      const eq = arg.indexOf('='); const kind = table.value[arg.slice(2, eq < 0 ? undefined : eq)];
      if (kind) {
        if (eq >= 0) { const vRaw = tok.raw.slice(eq + 1); if (kind === 'pattern' && grepPatternTokenOk(vRaw)) spans.push({ start: tok.start + eq + 1, end: tok.end, raw: vRaw }); }
        else if (takesValue(kind) && i + 1 < args.length) {
          if (kind === 'pattern' && grepPatternTokenOk(args[i + 1].raw)) spans.push(args[i + 1]);
          i++;
        }
        continue;
      }
    }
    if (!endOptions && table && /^-[^-]/.test(arg)) {
      let consumed = false;
      for (let n = 1; n < arg.length; n++) {
        const kind = table.value[arg[n]]; if (!kind || !takesValue(kind)) continue;
        const attached = arg.slice(n + 1);
        if (attached) { const vRaw = tok.raw.slice(n + 1); if (kind === 'pattern' && grepPatternTokenOk(vRaw)) spans.push({ start: tok.start + n + 1, end: tok.end, raw: vRaw }); }
        else if (i + 1 < args.length) { if (kind === 'pattern' && grepPatternTokenOk(args[i + 1].raw)) spans.push(args[i + 1]); i++; }
        consumed = true; break;
      }
      if (consumed) continue;
      if (arg !== '-') continue;
    }
    if (!endOptions && arg.startsWith('-') && arg !== '-') continue;
    if (firstNonOption) {
      firstNonOption = false;
      if (!hasPatternOption && grepPatternTokenOk(tok.raw)) spans.push(tok);
    }
  }
  return spans;
}
function maskGrepPatterns(text) {
  const parts = splitCommandsWithSeps(text);
  if (!parts.length) return text;
  let out = '';
  for (const part of parts) {
    let seg = part.text;
    const spans = grepPatternSpans(seg, text).sort((a, b) => b.start - a.start);
    for (const s of spans) {
      const repl = s.raw.startsWith("'") ? "''" : s.raw.startsWith('"') ? '""' : 'x';
      seg = seg.slice(0, s.start) + repl + seg.slice(s.end);
    }
    out += seg;
    if (part.sep) out += part.sep;
  }
  return out;
}
// outerText：text 是整段 shell 命令，要跑的內文都看得到。只有這種、而且拿掉外面的重導後沒有寫入字樣，才放寬萬用字元的上限。
function textWriteDecision(text, payload, { home = null, jsComments = false, pyComments = false, reads = false, outerText = false, dataPaths = null } = {}) {
  if (typeof text !== 'string') return null;
  let body = jsComments ? maskJsComments(text) : pyComments ? maskPyComments(text) : text;
  if (outerText && !reads) body = maskGrepPatterns(body);
  // WRITE_HINT 照舊看沒遮罩的原文（python 稿的寫入字樣可能在註解裡，如 `# a > b`）；遮罩只拿掉路徑候選。
  if (!reads && !WRITE_HINT.test(jsComments ? body : text)) return null;
  const cwd = payload.cwd || process.cwd();
  const homes = protectedHomes();
  const program = outerText && !reads ? withoutShellRedirects(text) : null;
  const fromText = program !== null && !WRITE_HINT.test(program);
  for (const cand of extractPathCandidates(body, { jsComments: false, masked: jsComments || pyComments })) {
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
    if (t && !dataPaths?.has(t)) return t;
  }
  return null;
}
// 01MAKP7V4X40WFAHKSXPHECZT1 第三輪：ssh 一進去就在家目錄，相對路徑與經變數的路徑都可能指向設定
// 目錄。對內文抽出的每個路徑：先拿掉引號和反斜線、把連續的 `/` 併成一個、拿掉 `./`、把字面
// `a/../` 收掉，再看有沒有一段是 .claude（或以 . [ { ? 開頭、能配到 .claude 的萬用字元樣式）。
// 有的話看它前面是什麼：相對路徑第一段、家目錄錨（~、~名字、$HOME、${HOME}、/root、/home/<一段>，
// 那一段可以是萬用字元或變數）、有變數／命令替換／萬用字元看不出是不是家目錄、收不掉的 `..` → 擋；
// 全是字面目錄而且比家目錄深（$HOME/projects/app/.claude、~/projects/app/.claude、projects/app/.claude）→ 放。
// .claude.json、.claude-profiles 不是 .claude 這一段。仍然只看字面，不碰本機檔案系統。
const SSH_PLAIN_SEG_RE = /^[A-Za-z0-9_.-]+$/;
function sshCollapseDotDot(segs) {
  const out = [];
  for (const seg of segs) {
    if (seg === '..' && out.length && out[out.length - 1] !== '..' && SSH_PLAIN_SEG_RE.test(out[out.length - 1])) out.pop();
    else out.push(seg);
  }
  return out;
}
// 用寬鬆面比（點名也配得到）：能配到 .claude 的樣式就照擋，fail closed。
function sshSegMatchesClaude(seg) {
  const saved = globShellDots;
  globShellDots = false;
  try { return globSegMatches(seg, '.claude'); } finally { globShellDots = saved; }
}
function sshPathHitsClaude(cand) {
  const s = String(cand || '').replace(/['"\\]/g, '');
  if (!s) return false;
  const abs = s.startsWith('/');
  let segs = s.split('/').filter((x) => x !== '' && x !== '.');
  segs = sshCollapseDotDot(segs);
  const at = segs.findIndex((seg) => seg === '.claude' || (/^[.[{?]/.test(seg) && sshSegMatchesClaude(seg)));
  if (at < 0) return false;
  if (segs.includes('..')) return true; // 收不掉的 ..
  const prefix = segs.slice(0, at);
  if (!prefix.length) return true; // 相對路徑的第一段
  if (prefix.some((seg) => /[$`*?[{]/.test(seg))) return true; // 有變數、替換或萬用字元，看不出是不是家目錄
  const first = prefix[0];
  const anchor = (prefix.length === 1 && (/^~/.test(first) || (abs && first === 'root')))
    || (abs && first === 'home' && prefix.length <= 2);
  return anchor; // 家目錄錨 → 擋；比家目錄深的字面 → 放
}
// ssh 內文拆成一段一段：echo、printf 開頭（無 $(…) 或反引號）與註解的段落不看，其餘段落裡的
// 路徑照 sshPathHitsClaude 判；cd 的參數照同一條看（splitCommandsWithSeps 本來就整段丟掉註解，
// 註解段走不到這裡）。第一段的開頭是 ssh 的主機名或選項，不是遠端指令的詞，先拿掉。
// 01MAKP7V4X40WFAHKSXPHECZT1 第三輪：除了既有的路徑候選，再逐詞抽（words 已拿掉引號與反斜線），
// 裸的 `.claude` operand（tar -C ~ .claude）、樣式 operand（*/.claude/*）與內文再包一層（bash -c、
// sudo -u x sh -c、python3 -c、$(…)、反引號、< 重導）裡的路徑才抽得到，照同一條判。
function sshInlineReadHit(inline) {
  const segs = splitCommandsWithSeps(String(inline || ''));
  for (let i = 0; i < segs.length; i++) {
    let text = segs[i].text;
    if (i === 0) text = text.replace(/^\S+\s+/, '');
    if (!text || text.startsWith('#')) continue;
    const ws2 = words(text);
    if (!ws2.length) continue;
    const head = path.basename(ws2[0]);
    if ((head === 'echo' || head === 'printf') && !/\$\(|`/.test(text)) continue;
    const cands = extractPathCandidates(text);
    for (const w of ws2) cands.push(w);
    for (const cand of cands) {
      if (sshPathHitsClaude(cand)) return cand;
    }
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
// Fleet-Task 01MAKR2MQWD241R4T6S3KGD50Q: the piped bytes ARE the program only when no program is named at
// all — bare `bash`/`python3`, a leading `-`, interpreter flags. A -c/-e/-m body or a script operand means
// the pipe is DATA for that program (`cat data | python3 -c 'read stdin'`), and `bash -n` never executes.
function stdinProgram(cmd, args) {
  const before = [];
  for (const a of args) { if (a === '-' || a.startsWith('-')) before.push(a); else break; }
  if (SHELLS.has(cmd) || cmd === 'dash') return !args.some((a) => a === '--command' || /^-[A-Za-z]*c/.test(a))
    && !before.some((a) => /^-[A-Za-z]*n/.test(a)) && (firstOperand(args) === null || firstOperand(args) === '-');
  if (INTERPRETERS.has(cmd)) return !args.some((a) => /^-[A-Za-z]*[ceEm]$/.test(a)) && (firstOperand(args) === null || firstOperand(args) === '-');
  return false;
}
// Fleet-Task 01MAKR2MQWD241R4T6S3KGD50Q: `python3 - <data> <<'PY' ... PY` — the program is the
// here-doc body on stdin and the operands are data files, not a script to scan. Only the exact
// whole-command shape with an AST-checked, data-only body (no imports beyond sys/json, no
// file access except sys.argv[N]) may exempt the operands from the script-body scan; any
// doubt falls through to the old judgment.
const STDIN_HEREDOC_CHECKER = String.raw`import ast, sys

CALL_NAMES = {'open', 'print', 'len', 'str', 'int', 'sorted', 'enumerate', 'range', 'set', 'list', 'dict', 'max', 'min', 'sum', 'repr'}
METHODS = {'read', 'readline', 'readlines', 'split', 'splitlines', 'strip', 'rstrip', 'lstrip', 'join', 'startswith', 'endswith', 'get', 'items', 'keys', 'values', 'load', 'loads', 'append', 'add', 'format'}
NODES = (ast.Module, ast.Import, ast.alias, ast.Expr, ast.Assign, ast.AugAssign, ast.For, ast.With, ast.withitem, ast.If,
         ast.Continue, ast.Break, ast.Pass, ast.Call, ast.keyword, ast.Name, ast.Load, ast.Store, ast.Attribute,
         ast.Constant, ast.Subscript, ast.Slice, ast.Tuple, ast.List, ast.Dict, ast.Set, ast.ListComp, ast.SetComp,
         ast.DictComp, ast.GeneratorExp, ast.comprehension, ast.IfExp, ast.BoolOp, ast.BinOp, ast.UnaryOp, ast.Compare,
         ast.boolop, ast.operator, ast.unaryop, ast.cmpop, ast.JoinedStr, ast.FormattedValue)


def ok(tree):
    stored = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
    if any(s in CALL_NAMES or s in ('sys', 'json') or s.startswith('__') for s in stored):
        return False
    funcs = {id(n.func) for n in ast.walk(tree) if isinstance(n, ast.Call)}
    # sys.argv is only ever indexed for reading (or counted): no alias, no write, no method.
    readonly = {id(n.value) for n in ast.walk(tree) if isinstance(n, ast.Subscript) and isinstance(n.ctx, ast.Load)}
    readonly |= {id(n.args[0]) for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
                 and n.func.id == 'len' and len(n.args) == 1}
    for n in ast.walk(tree):
        if not isinstance(n, NODES):
            return False
        if isinstance(n, ast.alias) and (n.name not in ('sys', 'json') or n.asname):
            return False
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load):
            if n.id not in stored and n.id not in ('sys', 'json') and not (n.id in CALL_NAMES and id(n) in funcs):
                return False
        if isinstance(n, ast.Attribute):
            if not isinstance(n.ctx, ast.Load) or n.attr.startswith('_'):
                return False
            of_sys = isinstance(n.value, ast.Name) and n.value.id == 'sys'
            if of_sys:
                if n.attr not in ('argv', 'stdin') or (n.attr == 'argv' and id(n) not in readonly):
                    return False
            elif not (id(n) in funcs and n.attr in METHODS):
                return False
        if isinstance(n, ast.Call):
            f = n.func
            if not isinstance(f, (ast.Name, ast.Attribute)):
                return False
            name = f.id if isinstance(f, ast.Name) else None
            if name is not None and name not in CALL_NAMES:
                return False
            allowed_kw = {'print': ('sep', 'end'), 'open': ('encoding',)}.get(name, ())
            if any(k.arg not in allowed_kw or not isinstance(k.value, ast.Constant) for k in n.keywords):
                return False
            if name == 'open':
                a = n.args
                if len(a) != 1 or not (isinstance(a[0], ast.Subscript) and isinstance(a[0].value, ast.Attribute)
                                       and isinstance(a[0].value.value, ast.Name) and a[0].value.value.id == 'sys'
                                       and a[0].value.attr == 'argv' and isinstance(a[0].slice, ast.Constant)
                                       and type(a[0].slice.value) is int and a[0].slice.value >= 1):
                    return False
    return True


try:
    good = ok(ast.parse(sys.stdin.read()))
    names = sorted(sys.stdlib_module_names)
except Exception:
    good = False
if not good:
    sys.exit(1)
print('\n'.join(names))
`;
const TEXT_REPLACEMENT_CHECKER = String.raw`import ast, json, sys

paths = []
bindings = {}
FORBIDDEN = {'open', 'print', 'Path', 'sys'}

def is_str(n):
    return isinstance(n, ast.Constant) and type(n.value) is str

def is_int(n):
    return isinstance(n, ast.Constant) and type(n.value) is int

def str_operand(n):
    if is_str(n):
        return True
    return isinstance(n, ast.Name) and bindings.get(n.id, (None,))[0] == 'lit'

def argv_operand(n):
    if (isinstance(n, ast.Subscript) and isinstance(n.value, ast.Attribute) and n.value.attr == 'argv'
            and isinstance(n.value.value, ast.Name) and n.value.value.id == 'sys'
            and is_int(n.slice) and n.slice.value >= 1):
        return {'argv': n.slice.value}
    return None

def path_operand(n):
    if is_str(n):
        return {'lit': n.value}
    if isinstance(n, ast.Name):
        b = bindings.get(n.id)
        if b and b[0] == 'lit':
            return {'lit': b[1]}
        if b and b[0] in ('pathlib', 'argv'):
            return dict(b[1])
    return argv_operand(n)

def record(n):
    op = path_operand(n)
    if op is None:
        return None
    paths.append(op)
    return op

def check_replace_call(n):
    if not (isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == 'replace'):
        return False
    recv = n.func.value
    if not (isinstance(recv, ast.Name) and bindings.get(recv.id, (None,))[0] == 'content'):
        return False
    if not (2 <= len(n.args) <= 3) or n.keywords:
        return False
    if not str_operand(n.args[0]) or not str_operand(n.args[1]):
        return False
    return len(n.args) == 2 or is_int(n.args[2])

def check_open_call(n, want_mode):
    if not (isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == 'open'):
        return False
    if want_mode:
        if len(n.args) != 2 or n.keywords or not is_str(n.args[1]) or n.args[1].value != 'w':
            return False
    else:
        if len(n.args) != 1:
            return False
        for k in n.keywords:
            if k.arg != 'encoding' or not is_str(k.value):
                return False
    return record(n.args[0]) is not None

def check_read_call(n):
    if not (isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == 'read'):
        return False
    if n.args or n.keywords:
        return False
    return check_open_call(n.func.value, False)

def check_read_text_call(n):
    if not (isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == 'read_text'):
        return False
    if n.args:
        return False
    if not (isinstance(n.func.value, ast.Name) and bindings.get(n.func.value.id, (None,))[0] == 'pathlib'):
        return False
    return not n.keywords or (len(n.keywords) == 1 and n.keywords[0].arg == 'encoding' and is_str(n.keywords[0].value))

def write_chain_ok(n):
    while isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == 'replace':
        if not (2 <= len(n.args) <= 3) or n.keywords or not str_operand(n.args[0]) or not str_operand(n.args[1]):
            return False
        if len(n.args) == 3 and not is_int(n.args[2]):
            return False
        n = n.func.value
    if isinstance(n, ast.Name):
        return bindings.get(n.id, (None,))[0] == 'content'
    return check_read_text_call(n)

try:
    tree = ast.parse(sys.stdin.read())
    ok = True
    for stmt in tree.body:
        if isinstance(stmt, ast.Import):
            if not (len(stmt.names) == 1 and stmt.names[0].name == 'sys' and stmt.names[0].asname is None):
                ok = False; break
        elif isinstance(stmt, ast.ImportFrom):
            if not (stmt.module == 'pathlib' and stmt.level == 0 and len(stmt.names) == 1
                    and stmt.names[0].name == 'Path' and stmt.names[0].asname is None):
                ok = False; break
        elif isinstance(stmt, ast.Assign):
            if len(stmt.targets) != 1 or not isinstance(stmt.targets[0], ast.Name) or stmt.targets[0].id in FORBIDDEN:
                ok = False; break
            name = stmt.targets[0].id
            v = stmt.value
            if is_str(v):
                if name in bindings: ok = False; break
                bindings[name] = ('lit', v.value)
            elif (isinstance(v, ast.Call) and isinstance(v.func, ast.Name) and v.func.id == 'Path'
                    and len(v.args) == 1 and is_str(v.args[0]) and not v.keywords):
                if name in bindings: ok = False; break
                op = {'lit': v.args[0].value}; paths.append(op)
                bindings[name] = ('pathlib', op)
            elif argv_operand(v) is not None:
                if name in bindings: ok = False; break
                op = argv_operand(v); paths.append(op)
                bindings[name] = ('argv', op)
            elif (isinstance(v, ast.Call) and isinstance(v.func, ast.Attribute) and v.func.attr == 'read'
                    and check_read_call(v)):
                if name in bindings: ok = False; break
                bindings[name] = ('content',)
            elif isinstance(v, ast.Call) and isinstance(v.func, ast.Attribute) and v.func.attr == 'read_text' and check_read_text_call(v):
                if name in bindings: ok = False; break
                bindings[name] = ('content',)
            elif isinstance(v, ast.Call) and isinstance(v.func, ast.Attribute) and v.func.attr == 'replace' and check_replace_call(v):
                recv = v.func.value.id
                if name in bindings and not (name == recv and bindings.get(name, (None,))[0] == 'content'):
                    ok = False; break
                bindings[name] = ('content',)
            else:
                ok = False; break
        elif isinstance(stmt, ast.Assert) and stmt.msg is None:
            t = stmt.test
            if isinstance(t, ast.Compare) and len(t.ops) == 1 and isinstance(t.ops[0], ast.In) and len(t.comparators) == 1:
                if not (str_operand(t.left) and isinstance(t.comparators[0], ast.Name)
                        and bindings.get(t.comparators[0].id, (None,))[0] == 'content'):
                    ok = False; break
            elif (isinstance(t, ast.Compare) and len(t.ops) == 1 and isinstance(t.ops[0], ast.Eq) and len(t.comparators) == 1
                    and isinstance(t.left, ast.Call) and isinstance(t.left.func, ast.Attribute) and t.left.func.attr == 'count'
                    and isinstance(t.left.func.value, ast.Name) and bindings.get(t.left.func.value.id, (None,))[0] == 'content'
                    and len(t.left.args) == 1 and not t.left.keywords and str_operand(t.left.args[0]) and is_int(t.comparators[0])):
                pass
            else:
                ok = False; break
        elif isinstance(stmt, ast.Expr):
            v = stmt.value
            if isinstance(v, ast.Call) and isinstance(v.func, ast.Name) and v.func.id == 'print':
                if not (len(v.args) == 1 and is_str(v.args[0]) and not v.keywords):
                    ok = False; break
            elif isinstance(v, ast.Call) and isinstance(v.func, ast.Attribute) and v.func.attr == 'write' and check_open_call(v.func.value, True):
                if not (len(v.args) == 1 and isinstance(v.args[0], ast.Name)
                        and bindings.get(v.args[0].id, (None,))[0] == 'content' and not v.keywords):
                    ok = False; break
            elif (isinstance(v, ast.Call) and isinstance(v.func, ast.Attribute) and v.func.attr == 'write_text'
                    and isinstance(v.func.value, ast.Name) and bindings.get(v.func.value.id, (None,))[0] == 'pathlib'
                    and len(v.args) == 1 and not v.keywords and write_chain_ok(v.args[0])):
                pass
            else:
                ok = False; break
        else:
            ok = False; break
    # A text replacement program replaces and writes back; anything less is judged as before.
    if ok:
        attrs = {n.func.attr for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)}
        ok = 'replace' in attrs and bool(attrs & {'write', 'write_text'})
except Exception:
    ok = False
if not ok:
    sys.exit(1)
print(json.dumps({'paths': paths, 'stdlib': sorted(sys.stdlib_module_names)}))
`;
const PLAIN_ARG = '[A-Za-z0-9_./][A-Za-z0-9_./-]*';
const TEXT_REPLACEMENT_HEREDOC_RE = new RegExp(`^python3 -((?: ${PLAIN_ARG})*) <<(['"])([A-Z][A-Z0-9_]*)\\2\\n([\\s\\S]*?)\\n\\3\\n?$`);
const TEXT_REPLACEMENT_SCRIPT_RE = new RegExp(`^python3 (${PLAIN_ARG})((?: ${PLAIN_ARG})*)$`);
// An inherited search path or home lets python load startup code this guard never looked at.
// 已知餘量（PM 裁 01MB071TJ2，單 01MAZZ81ZXT6DHN021XACXSBDZ）：PYTHONUSERBASE、PYTHONPLATLIBDIR
// 與使用者站台的 .pth 不查。底版本來就放行同樣的 python 啟動，這裡沒有多開口。
function pythonStartupOverridden() { return Boolean(process.env.PYTHONPATH || process.env.PYTHONHOME); }
// A coding cookie makes python decode the program differently from the text checked here. Python
// also ends a line at a bare CR, so any CR is refused, and so is the word on either of two lines.
function codingCookiePossible(body) {
  return body.includes('\r') || body.split('\n', 2).some((l) => /coding[:=]/.test(l));
}
function runTextReplacementChecker(body) {
  if (codingCookiePossible(body)) return null;
  try {
    const { spawnSync } = require('node:child_process');
    const r = spawnSync('python3', ['-I', '-S', '-c', TEXT_REPLACEMENT_CHECKER], { input: body, timeout: 1000 });
    if (r.status !== 0 || !r.stdout) return null;
    const out = JSON.parse(String(r.stdout));
    return Array.isArray(out.paths) && Array.isArray(out.stdlib) ? out : null;
  } catch { return null; }
}
// Python puts the program's directory (cwd for stdin) ahead of the standard library, and the
// modules an accepted program loads load others in turn. Any importable stdlib name there counts.
function stdlibShadowed(dir, stdlib) {
  const known = new Set(stdlib);
  try {
    return fs.readdirSync(dir).some((n) => {
      const stem = n.split('.')[0];
      if (!known.has(stem)) return false;
      if (/\.(?:py|pyc|so)$/.test(n)) return true;
      let inner;
      try { inner = fs.readdirSync(path.join(dir, n)); } catch (e) { return e.code !== 'ENOTDIR'; }
      return inner.some((i) => i.startsWith('__init__.'));
    });
  } catch { return true; }
}
function textReplacementPathsOk(checked, args, cwd, here, importDir) {
  if (!checked || stdlibShadowed(importDir, checked.stdlib)) return false;
  const { paths } = checked;
  let names;
  try { names = fs.readdirSync(importDir); } catch { return false; }
  if (names.some((n) => n === 'pathlib' || n === 'pathlib.py' || n === 'sys.py' || n.startsWith('pathlib.'))) return false;
  for (const op of paths) {
    let raw;
    if (op && typeof op.lit === 'string') raw = op.lit;
    else if (op && Number.isInteger(op.argv) && op.argv >= 1) raw = args[op.argv - 1];
    else return false;
    if (typeof raw !== 'string' || raw.startsWith('~') || raw.includes('$')) return false;
    if (targetDecision(raw, here, { write: true })) return false;
    const resolved = realOrLexical(expand(raw, cwd), cwd);
    if (isUnresolvedPath(resolved) || targetDecision(resolved, here, { write: true, resolved: true })) return false;
  }
  return true;
}
function textReplacementAccepted(command, cwd, here) {
  if ((typeof commandRedefined === 'function' && commandRedefined('python3')) || pythonStartupOverridden()) return false;
  const cmd = String(command || '');
  const hm = TEXT_REPLACEMENT_HEREDOC_RE.exec(cmd);
  if (hm) {
    const args = hm[1] ? hm[1].trim().split(/\s+/) : [];
    const body = hm[4];
    if (body.split('\n').some((l) => l === hm[3])) return false;
    const paths = runTextReplacementChecker(body);
    return textReplacementPathsOk(paths, args, cwd, here, cwd);
  }
  const sm = TEXT_REPLACEMENT_SCRIPT_RE.exec(cmd);
  if (!sm) return false;
  if (targetDecision(sm[1], here, { write: true })) return false;
  const resolvedScript = realOrLexical(sm[1], cwd);
  if (isUnresolvedPath(resolvedScript)) return false;
  if (targetDecision(resolvedScript, here, { write: true, resolved: true })) return false;
  const scriptPath = path.resolve(cwd, sm[1]);
  let body;
  try { body = fs.readFileSync(scriptPath, 'utf8'); } catch { return false; }
  const args = sm[2] ? sm[2].trim().split(/\s+/) : [];
  const paths = runTextReplacementChecker(body);
  if (paths === null) return false;
  if (!textReplacementPathsOk(paths, args, cwd, here, path.dirname(scriptPath))) return false;
  if (path.dirname(resolvedScript) !== path.dirname(scriptPath)
    && !textReplacementPathsOk(paths, args, cwd, here, path.dirname(resolvedScript))) return false;
  return true;
}
function stdinDataHeredoc(command, cwd, here) {
  const m = /^python3 -((?: [A-Za-z0-9_./][A-Za-z0-9_./-]*)+) <<(['"])([A-Z][A-Z0-9_]*)\2\n([\s\S]*?)\n\3\n?$/.exec(String(command || ''));
  if (!m || commandRedefined('python3') || pythonStartupOverridden()) return false;
  const args = m[1].split(' ').filter(Boolean);
  const body = m[4];
  if (body.split('\n').some((l) => l === m[3]) || codingCookiePossible(body)) return false;
  if (args.some((arg) => targetDecision(expand(arg, cwd), here))) return false;
  let names;
  try { names = fs.readdirSync(cwd); } catch { return false; }
  if (names.some((n) => n === 'json' || n.startsWith('json.'))) return false;
  try {
    const { spawnSync } = require('node:child_process');
    const r = spawnSync('python3', ['-I', '-S', '-c', STDIN_HEREDOC_CHECKER], { input: body, timeout: 1000, encoding: 'utf8' });
    return r.status === 0 && !stdlibShadowed(cwd, r.stdout.split('\n'));
  } catch { return false; }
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
// 01MAHJ9DHE0ZHNA2NJV09P8M1R 誤擋一: a file the command executes directly is not script
// text when the kernel would really load it as ELF. The four magic bytes, little-endian
// e_ident (EI_DATA 1 — every supported architecture is little-endian, so the big-endian
// read path is gone) and version 1 are required; so are the rest of e_ident (bytes 7-8
// below 0x20 and not 0x0a, bytes 9-15 zero), the bitness the running architecture demands
// (EI_CLASS 2 for x64/arm64, 1 for ia32 — the class is bound to the architecture, a header
// claiming the wrong bitness is not loadable), the class-sized header (52/64 bytes, the file
// at least that long), e_type 2 or 3, e_machine equal to this architecture (x64→62,
// arm64→183, ia32→3; any other architecture never qualifies), e_version 1, e_ehsize equal
// to the header size, e_phentsize 32/56, e_phnum 1..512, and the whole program header table
// inside the file (fstat size) AND inside the bytes read. The whole program header table is
// walked before any verdict — no early return on the first qualifying PT_LOAD: at least one
// PT_LOAD must have a file range inside the file with a non-zero file size, and PT_INTERP
// (type 3) is judged wherever it sits in the table: at most one entry, and when present its
// file size is 2..4096, the whole segment lies inside the bytes read, the first byte is '/'
// and the last is NUL. Any miss means the kernel rejects the image and the shell falls back
// to running the file as text, so the body scan runs as before — a file fed to
// bash/sh/python/node/source/. is scanned no matter what its header says, and ELF magic with
// an otherwise invalid header is still scanned.
const ELF_MACHINE = { x64: 62, arm64: 183, ia32: 3 };
function validElfHeader(buf, n, fileSize) {
  if (n < 64) return false;
  if (buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) return false;
  // Bitness bound to the running architecture: x64/arm64 demand EI_CLASS 2, ia32 demands 1.
  const cls = buf[4];
  if (cls !== (process.arch === 'ia32' ? 1 : 2)) return false;
  // Little-endian only (EI_DATA 1): all supported architectures are little-endian.
  if (buf[5] !== 1) return false;
  if (buf[6] !== 1) return false;
  if (buf[7] >= 0x20 || buf[7] === 0x0a || buf[8] >= 0x20 || buf[8] === 0x0a) return false;
  for (let i = 9; i <= 15; i++) if (buf[i] !== 0) return false;
  const ehsize = cls === 1 ? 52 : 64;
  if (!Number.isFinite(fileSize) || fileSize < ehsize) return false;
  const u16 = (o) => buf.readUInt16LE(o);
  const u32 = (o) => buf.readUInt32LE(o);
  const u64 = (o) => Number(buf.readBigUInt64LE(o));
  const eType = u16(16);
  if (eType !== 2 && eType !== 3) return false;
  const wantMachine = ELF_MACHINE[process.arch];
  if (!wantMachine || u16(18) !== wantMachine) return false;
  if (u32(20) !== 1) return false;
  if (u16(cls === 1 ? 40 : 52) !== ehsize) return false;
  const phentsize = cls === 1 ? 32 : 56;
  if (u16(cls === 1 ? 42 : 54) !== phentsize) return false;
  const phnum = u16(cls === 1 ? 44 : 56);
  if (phnum < 1 || phnum > 512) return false;
  const phoff = cls === 1 ? u32(28) : u64(32);
  const tableEnd = phoff + phnum * phentsize;
  if (tableEnd > fileSize || tableEnd > n) return false;
  // Walk the whole table; only then return. A qualifying PT_LOAD does not end the scan —
  // a PT_INTERP later in the table can still disqualify the header.
  let sawLoad = false;
  let interpAt = -1;
  for (let i = 0; i < phnum; i++) {
    const at = phoff + i * phentsize;
    const type = u32(at);
    if (type === 1) { // PT_LOAD
      const pOffset = cls === 1 ? u32(at + 4) : u64(at + 8);
      const pFilesz = cls === 1 ? u32(at + 16) : u64(at + 32);
      if (pFilesz > 0 && pOffset <= fileSize && pFilesz <= fileSize - pOffset) sawLoad = true;
    } else if (type === 3) { // PT_INTERP
      if (interpAt >= 0) return false; // more than one PT_INTERP: the kernel would not load it
      interpAt = at;
      const pOffset = cls === 1 ? u32(at + 4) : u64(at + 8);
      const pFilesz = cls === 1 ? u32(at + 16) : u64(at + 32);
      if (pFilesz < 2 || pFilesz > 4096) return false;
      if (pOffset > n || pFilesz > n - pOffset) return false; // whole segment inside the bytes read
      if (buf[pOffset] !== 0x2f || buf[pOffset + pFilesz - 1] !== 0) return false; // '/…\0'
    }
  }
  return sawLoad;
}
function isSqliteData(buf, n) {
  if (n < 100 || !buf.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) return false;
  const pageSize = buf.readUInt16BE(16);
  return (pageSize === 1 || (pageSize >= 512 && pageSize <= 32768 && (pageSize & (pageSize - 1)) === 0)) &&
    (buf[18] === 1 || buf[18] === 2) && (buf[19] === 1 || buf[19] === 2) &&
    buf[21] === 64 && buf[22] === 32 && buf[23] === 32;
}
let bodiesRead = new Set(); // by the current handle()
// guardmsg1: LIFO chain of files whose on-disk content the current handle() is judging,
// outermost first; the real trigger file is the top entry at the moment a hit is produced.
let contentChain = [];
let hitChainSnapshot = null; // chain copied at the first innermost hit; null until then
function readBounded(file, { dataArg = false, directExec = false } = {}) {
  bodiesRead.add(file);
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(SCRIPT_SCAN_BYTES);
      const n = fs.readSync(fd, buf, 0, SCRIPT_SCAN_BYTES, 0);
      if (binaryContentSkip(file, buf, n)) return null;
      if (directExec && validElfHeader(buf, n, st.size)) return null;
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
  // Inside a script body an unrecoverable variable (option arrays built at run time) is
  // judged by its literal text, not by what it was ever assigned. Typed commands keep
  // the stricter assigned-value check.
  const substitute = (a) => {
    const sub = substituteLiteralVar(a);
    return here.scriptPath && sub?.unresolved ? null : sub;
  };
  const subProgram = program ? substitute(program) : null;
  if (subProgram?.unresolved && unresolvedVarMentionsCfg(subProgram, cwd)) return program;
  if (subProgram ? isOwnTranscript(subProgram.value, here) : program && isOwnTranscript(program, here)) return expand(subProgram ? subProgram.value : program, cwd);
  if (consumesStdin(cmd, args) && cmd !== 'ssh') {
    const fed = [...stdin];
    if (previous && previous.sep === '|') {
      const producer = unwrapCommand(words(previous.text), 0);
      if (['cat', 'head', 'tail'].includes(producer.cmd)) fed.push(...producer.args);
    }
    const hit = fed.find((a) => {
      const sub = substitute(a);
      if (sub?.unresolved) return unresolvedVarMentionsCfg(sub, cwd);
      return isOwnTranscript(sub ? sub.value : a, here);
    });
    if (hit) return expand((substitute(hit) || {}).value || hit, cwd);
  }
  if (!INTERPRETERS.has(cmd)) return null;
  const projects = path.join(seatConfigDir(), 'projects');
  const resolved = realOrLexical(projects);
  const roots = [projects];
  if (!isUnresolvedPath(resolved) && resolved !== projects) roots.push(resolved);
  for (let i = 0; i < args.length; i++) {
    const sub = substitute(args[i]);
    if (sub?.unresolved) {
      if (unresolvedVarMentionsCfg(sub, cwd)) return args[i];
      // Tokenization strips quotes. Resolve the directory separately from the wildcard.
      if (args[i].endsWith('/*')) {
        const dir = substituteLiteralVar(args[i].slice(0, -2))?.value;
        if (dir && roots.includes(expand(dir, cwd))) return args[i];
      }
      continue;
    }
    const arg = sub ? sub.value : args[i];
    const eq = arg.startsWith('-') ? arg.indexOf('=') : -1;
    if (arg.startsWith('-') && eq < 0) continue;
    const value = arg.slice(eq + 1);
    if (!value || /[\s'"`();]/.test(value)) continue;
    if (OUTPUT_OPTION_RE.test(eq < 0 ? args[i - 1] || '' : arg.slice(0, eq))) {
      const hit = targetDecision(value, here, { write: true }); if (hit) return hit;
      continue;
    }
    const glob = value.search(/[*?[\]{}]/);
    const p = expand(glob < 0 ? value : value.slice(0, value.lastIndexOf('/', glob) + 1) || '.', cwd);
    const rel = ownProjectRel(p, here);
    if (rel !== null && /^memory(?:\/|$)/.test(rel)) continue;
    if (sub && roots.some((root) => isOwnProject(p, root)) && !(rel !== null && p.endsWith('.jsonl'))) return p;
    if (rel === null && !(glob >= 0 && roots.includes(p))) continue;
    if (glob >= 0 || cachedStat(p)?.isDirectory()) { ownDirToInterp.add(p); return p; }
  }
  return null;
}
function trailingScriptArgPaths(segment, cwd, fullCommand = '', runnerPins = RUNNER_PINS) {
  const raw = redirAwareWords(segment);
  const words = [];
  const raws = [];
  for (let i = 0; i < raw.length; i += 1) {
    const red = redirTok(raw[i]);
    if (red) { if (red.needsTarget) i += 1; continue; }
    raws.push(raw[i]);
    words.push(raw[i].replace(/^['"]|['"]$/g, ''));
  }
  const LEAD = new Set(['{', '}', '!', 'time', 'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'in', '[[', ']]']);
  while (words.length && LEAD.has(words[0])) { words.shift(); raws.shift(); }
  const parsed = unwrapCommand(words, 0);
  if (!parsed.cmd) return [];
  const cmd = parsed.cmd;
  const args = parsed.args || [];
  const argRaws = raws.slice(parsed.commandIndex + 1);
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
  if (parsed.raw && (String(parsed.raw).includes('/') || String(parsed.raw).startsWith('.'))) {
    const literal = afterLiteral(args);
    if (literal.length) return literal;
    return runnerDataArgs(String(parsed.raw), args, argRaws, cwd, String(fullCommand || ''), runnerPins);
  }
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
// `bash $A/gate.sh …` where this same command set A once, earlier, to a literal absolute path is the
// literal script call: returns { script, rest } or null. Only the statement shapes listed here may
// surround it; every other shape returns null.
const VAR_SCRIPT_RE = /^("?)\$(?:([A-Z])|\{([A-Z])\})((?:\/[A-Za-z0-9_.-]+)+)\1$/;
const VAR_LITERAL_DIR_RE = /^[A-Za-z0-9_./-]+$/;
const VAR_PLAIN_WORD_RE = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
function literalVarScript(segment, command, cwd) {
  const argv = redirAwareWords(String(segment).replace(/^\s*(?:[({]\s*)+/, ''));
  if (!SHELLS.has(argv[0]) && argv[0] !== 'dash') return null;
  const m = VAR_SCRIPT_RE.exec(argv[1] || '');
  const text = String(command || '');
  if (!m || /`|[<>]\(|<</.test(text)) return null;
  const name = m[2] || m[3];
  // No other `$` anywhere in the command: only `$A` and `${A}` of this one letter.
  if (new RegExp(`\\$(?!${name}(?![A-Za-z0-9_])|\\{${name}\\})`).test(text)) return null;
  const parts = splitCommandsWithSeps(text);
  const assign = new RegExp(`^${name}=(/[A-Za-z0-9_./-]+)$`);
  const at = parts.findIndex((part) => assign.test(part.text));
  // A statement of its own: not after && || | &, not itself piped or backgrounded, not inside a group.
  const plainSep = (sep) => sep === ';' || sep === '\n' || sep === '';
  if (at < 0 || !plainSep(parts[at].sep) || (at > 0 && !plainSep(parts[at - 1].sep))) return null;
  if (parts.slice(0, at).some((part) => /[(){}]/.test(part.text))) return null;
  if (parts.filter((part) => part.text === segment).length !== 1 || parts.findIndex((part) => part.text === segment) < at) return null;
  const value = assign.exec(parts[at].text)[1];
  const script = path.normalize(value + m[4]);
  const dir = realOrLexical(value);
  const within = (child, parent) => child === parent || child.startsWith(`${parent.replace(/\/$/, '')}/`);
  // The script is a regular file, not a link, really under the directory, and nowhere near a .git.
  if (value.split('/').includes('..') || m[4].split('/').includes('..') || !cachedLstat(script)?.isFile()) return null;
  const real = realOrLexical(script);
  if (!within(real, dir) || [value, script, dir, real].some((file) => file.split('/').includes('.git'))) return null;
  // The script call alone may send its output to a literal log file outside the directory, never appending.
  const logOutside = (file) => !file.split('/').includes('..') && !/^\/(?:dev|proc)\//.test(file)
    && !within(path.normalize(file), path.normalize(value)) && !within(realOrLexical(file), dir);
  const lookup = key => key === name ? value : undefined;
  const invocation = guardTokens(segment, lookup);
  if (!invocation || invocation[0]?.raw !== argv[0] || invocation[1]?.raw !== argv[1]) return null;
  const args = invocation.slice(2).filter(t => !t.op);
  const writes = (part, call) => {
    const tokens = call ? invocation : guardTokens(part, lookup);
    if (!tokens) return true;
    const logs = tokens.filter(t => t.target && t.target.raw !== '/dev/null');
    if (!logs.length) return false;
    if (!call) return true;
    // Argument files (for the target-equals-an-argument check), resolved the same
    // way the caller later expands `rest`.
    const argPaths = new Set();
    const addArgPath = (lexical) => {
      if (!lexical) return;
      argPaths.add(path.normalize(lexical));
      const resolved = realOrLexical(lexical, cwd);
      if (!isUnresolvedPath(resolved)) argPaths.add(resolved);
    };
    for (const arg of args) {
      addArgPath(path.resolve(cwd, arg.value));
      if (arg.raw.startsWith('~')) addArgPath(expand(arg.value, cwd));
    }
    const targetSafe = (lexical) => {
      if (!lexical || lexical.split('/').includes('..') || lexical.split('/').includes('.git')) return false;
      if (cachedLstat(lexical)?.isSymbolicLink()) return false;
      const resolved = realOrLexical(lexical);
      if (isUnresolvedPath(resolved) || resolved.split('/').includes('.git')) return false;
      if (path.normalize(lexical) === path.normalize(script) || resolved === real || resolved === realOrLexical(script)) return false;
      if (argPaths.has(path.normalize(lexical)) || argPaths.has(resolved)) return false;
      // Handed to the existing write judgment: a target in a protected config
      // dir is never a safe log, even when it sits under the script directory.
      const cfgDirs = protectedConfigDirs(protectedHomes());
      if (configRoot(resolved, protectedHomes(), cfgDirs) || configRoot(path.normalize(lexical), protectedHomes(), cfgDirs)) return false;
      return true;
    };
    return logs.some(({ target }) => {
      const file = target.value;
      if (!path.isAbsolute(file) || !VAR_LITERAL_DIR_RE.test(file) || file.split('/').includes('..')) return true;
      const normalized = path.normalize(file);
      const inside = within(normalized, path.normalize(value));
      if (target.names.length ? !inside : target.raw !== file || (!inside && !logOutside(file))) return true;
      return !targetSafe(normalized);
    });
  };
  const marker = new RegExp(`^\\$(?:${name}|\\{${name}\\})/([A-Za-z0-9_.-]+\\.DONE)$`);
  const markers = (list) => list.length > 0 && list.every((word) => {
    const found = marker.exec(word);
    return Boolean(found) && path.join(value, found[1]) !== script;
  });
  const shapes = {
    cd: (args) => args.length === 1 && args[0].startsWith('/') && VAR_LITERAL_DIR_RE.test(args[0]),
    git: (args) => {
      const rest = args[0] === '-C' ? args.slice(2) : args;
      if (args[0] === '-C' && !VAR_LITERAL_DIR_RE.test(args[1] || '')) return false;
      return rest[0] === 'push' && rest.slice(1).every((w) => w === '-q' || w === '--quiet' || VAR_PLAIN_WORD_RE.test(w));
    },
    tail: (args) => args.every((w) => /^-\d+$/.test(w)),
    head: (args) => args.every((w) => /^-\d+$/.test(w)),
    rm: (args) => args[0] === '-f' && markers(args.slice(1)),
    touch: markers,
    echo: (args) => args.every((w) => VAR_PLAIN_WORD_RE.test(w)),
    true: (args) => args.length === 0,
  };
  const safe = (part, i) => {
    if (i === at) return true;
    const call = part.text === segment;
    if (writes(part.text, call)) return false;
    if (call) return !words(part.text).some((w) => /^[({]*[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(w));
    const ws = [];
    const raw = redirAwareWords(part.text.replace(/^\s*(?:[({]\s*)+/, ''));
    for (let k = 0; k < raw.length; k += 1) {
      const red = redirTok(raw[k]);
      if (red) { if (red.needsTarget) k += 1; continue; }
      const word = raw[k].replace(/[)}]+$/, '').replace(/^"(.*)"$/, '$1');
      if (word) ws.push(word);
    }
    return Object.hasOwn(shapes, ws[0]) && shapes[ws[0]](ws.slice(1));
  };
  if (!parts.every(safe)) return null;
  // Keep raw spelling for the caller's existing data-argument exemption.
  const rest = args.map(arg => arg.raw);
  const cfgDirs = protectedConfigDirs(protectedHomes());
  for (const arg of args) {
    if (!arg.value || arg.value.startsWith('-')) continue;
    const p = expand(arg.value, cwd);
    if (configRoot(path.normalize(p), protectedHomes(), cfgDirs) || configRoot(realOrLexical(p), protectedHomes(), cfgDirs)) return null;
  }
  return { script, rest };
}
// 01MATMAXSKJW23Q3356C76WXA7：本席本專案的單一 .jsonl 排在腳本後面當資料時，不把它的內文當腳本掃。
// 只認「node|python 選項… 腳本 資料…」這一種形狀，看不懂就回空集合、照舊掃。只給這個例外用的
// 額外選項（--name=數字：不吃下一個詞、不執行也不載入別的檔），不改直譯器的旗標判斷。
const OWN_DATA_EXTRA_OPTION = {
  node: /^--(?:stack-size|max-old-space-size|max-semi-space-size)=\d+$/,
};
// 正面清單：整段只能有這些字元；每個詞剝掉剛好一層外引號後，只能是普通路徑字元且不含 .. 段
// （node 按字面解 ..，守門按真路徑解），或 --名稱=數字 這種旗標。其他一律照舊掃。
const OWN_DATA_SEGMENT = /^[A-Za-z0-9_./=<>&'" \t-]*$/;
const OWN_DATA_PLAIN_WORD = /^(?:'([^'"]*)'|"([^'"]*)"|([^'"]*))$/;
const OWN_DATA_PATH_WORD = /^(?!(?:.*\/)?\.\.(?:\/|$))(?:[A-Za-z0-9_./-]+|--[a-z-]+=\d+)$/;
function ownTranscriptData(segment, here) {
  const out = new Set();
  const cwd = here.cwd || process.cwd();
  if (!OWN_DATA_SEGMENT.test(segment) || LEAD_WRAP_RE.test(segment)) return out;
  const raw = redirAwareWords(segment);
  const ws = [];
  const redirected = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const red = redirTok(raw[i]);
    const token = red ? (red.needsTarget ? raw[++i] || '' : red.target) : raw[i];
    const plain = OWN_DATA_PLAIN_WORD.exec(token);
    const word = plain ? plain[1] ?? plain[2] ?? plain[3] : '';
    if (!OWN_DATA_PATH_WORD.test(word)) return out;
    if (red) redirected.add(expand(word, cwd)); else ws.push(word);
  }
  // 開頭的 nice（可帶 -n 數字）只改排程優先序，後面照同一套判。
  let head = 0;
  if (ws[0] === 'nice' && !commandRedefined('nice')) head = ws[1] === '-n' && /^\d+$/.test(ws[2] || '') ? 3 : 1;
  const cmd = ws[head];
  if (!/^(?:node|python3?)$/.test(cmd || '') || commandRedefined(cmd)) return out;
  let at = head + 1;
  while (at < ws.length && (NO_VALUE_OPTION[cmd].test(ws[at]) || OWN_DATA_EXTRA_OPTION[cmd]?.test(ws[at]))) at += 1;
  const script = ws[at];
  if (!script || script.startsWith('-') || !/\.(?:js|cjs|mjs|py)$/.test(script) || !cachedStat(expand(script, cwd))?.isFile()) return out;
  // 腳本本身與它前面的詞指到的檔（含連結指過去的）一律照舊掃：那是當程式執行。
  const before = new Set(ws.slice(0, at + 1).map((w) => expand(w, cwd)));
  for (const w of ws.slice(at + 1)) {
    if (!w.endsWith('.jsonl')) continue;
    const p = expand(w, cwd);
    if (!p.endsWith('.jsonl') || before.has(p) || redirected.has(p)) continue;
    const st = cachedStat(p);
    if (st?.isFile() && st.nlink === 1 && ownProjectRel(p, here) !== null) out.add(p);
  }
  return out;
}
// 01MAW5KDN37R35MB6QM8S6RJ79：子 shell 包住的 node scripts/affected-suites.js 被跟讀時，稿裡的
// 說明文字提到 CLAUDE.md，守門把那份說明文件當程式讀而誤擋。豁免只給內容指紋相符的稿子：逐行比對
// 看不到稿子其他部分（審查舉出多種繞法），所以整支逐位元相同才算。稿子一改就回到原判，新版要重新
// 審過再把指紋加進來（claude-home-read-guard-docmention.test.js 會先紅）。
// 指令列形狀：整條只有一個子 shell、裡面一支 node 稿；可帶 timeout、旗標或裸字參數、寫到 .log、
// 2>&1、尾接 echo $?。別的段落（第二個指令、管線、另一個重導目標）一律不收。
const WRAPPED_NODE_RE = /^\s*\(\s*(?:timeout [0-9]+[smh]? )?node ([A-Za-z0-9_\/][A-Za-z0-9_.\/-]*\.[cm]?js)(?: --?[A-Za-z][A-Za-z-]*| [A-Za-z0-9_]+)*(?: > [A-Za-z0-9_-]+\.log)?(?: 2>&1)?(?:; echo \$\?)?\s*\)\s*$/;
const DOC_MENTION_SCRIPT_SHA256 = new Set([
  'f80ea26f043587e4a1d4ecf2cd4fc732f3b783ad518fc3ce520dd2ab1731a6a2', // develop c951b557a3
  '36e4059688935370d6212f5174ac6f86f77a1ed7efbce86a3910d4ba00792815', // develop aade11f9c：只改 SKIP 行辨識
]);
// 本席對話檔當資料交給腳本時，整段唯一的寫入字樣若只是重導向（2>&1、> 別的檔），那個檔沒有被寫：
// 重導向的目標本來就不在 ownData 裡。回傳可略過寫入判定的檔；其他路徑照舊判。
function redirectOnlyData(segment, ownData) {
  const program = ownData.size ? withoutShellRedirects(segment) : null;
  return program !== null && !WRITE_HINT.test(program) ? ownData : null;
}
function mentionOnlyDoc(file, followedText) {
  if (!followedText || !file.endsWith('.md')) return false;
  if (!DOC_MENTION_SCRIPT_SHA256.has(require('node:crypto').createHash('sha256').update(followedText).digest('hex'))) return false;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || (st.mode & 0o111) || st.size > SCRIPT_SCAN_BYTES) return false;
    return !fs.readFileSync(file, 'utf8').startsWith('#!');
  } catch { return false; }
}
// `git commit ... -m "$(cat <<'WORD' ... WORD\n)"`: no quote or backslash before the opening
// quote (so it really opens one), and no body line starting with WORD (bash may end there).
const GIT_PLAIN_WORDS = '(?: [A-Za-z0-9_./=:@-]+)*';
const GIT_HEREDOC_MESSAGE_RE = new RegExp(`^\\s*git commit${GIT_PLAIN_WORDS} (?:-[A-Za-z]*m|--message) "\\$\\(cat <<'([A-Z][A-Z0-9_]*)'\\n(?:(?!\\1)[^\\n]*\\n)*?\\1\\n\\)"${GIT_PLAIN_WORDS}(?: 2>&1)?\\s*$`);
// The only pipe stages naming a shell or interpreter that do not run what is piped in: a syntax
// check, json.tool, and an inline -c/-e program (the input is that program's data).
function neverRunsStdin(stage) {
  const args = stage.slice(1).filter((w) => w !== '2>&1' && w !== '2>/dev/null');
  const b = path.basename(stage[0]);
  if (commandRedefined(b)) return false;
  if (SHELLS.has(b)) return args.length === 1 && args[0] === '-n';
  if (/^python3?$/.test(b) && args.length === 2 && args[0] === '-m' && args[1] === 'json.tool') return true;
  return args.length >= 2 && (/^python3?$/.test(b) ? args[0] === '-c' : b === 'node' && args[0] === '-e');
}
function redirectScriptDecision(segment, here, depth, deadline, fullCommand, runnerPins = RUNNER_PINS, laterStages = []) {
  const cwd = here.cwd || process.cwd();
  if (depth === 0 && textReplacementAccepted(fullCommand, cwd, here)) return null;
  const cands = String(segment).split(/[\s<>|&;()'"`\\$]+/).filter(Boolean);
  const leadWrap = LEAD_WRAP_RE.test(segment);
  const shells = new Set([...SHELLS, 'dash']);
  const isShell = (w, i) => shells.has(path.basename(w)) || (i === 0 && (w === 'source' || w === '.'));
  const files = [];
  for (let i = 0; i < cands.length; i++) {
    if (isShell(cands[i], i)) continue;
    const p = expand(cands[i], cwd);
    const st = cachedStat(p); if (!st) continue; if (st.isFile() && !hangarBinSeatTool(p) && !(depth === 0 && pinnedSeatTool(p, fullCommand, cwd)) && !rootSbinHelperSkip(p, cwd)) files.push(p);
  }
  const dropArgs = new Set(trailingScriptArgPaths(segment, cwd, fullCommand, runnerPins));
  const viaVar = literalVarScript(segment, fullCommand, cwd);
  if (viaVar) {
    // Its arguments are data like a literal script call's; the script itself is opened and judged.
    for (const a of viaVar.rest) if (!a.startsWith('-') && !/[`$<>]/.test(a)) dropArgs.add(expand(a.replace(/^['"]|['"]$/g, ''), cwd));
    dropArgs.delete(viaVar.script);
    if (!files.includes(viaVar.script) && !hangarBinSeatTool(viaVar.script) && !rootSbinHelperSkip(viaVar.script, cwd)) files.push(viaVar.script);
  }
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
  const python = PY_INTERPRETER_RE.test(interpreter);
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
  // Fleet-Task 01MAKJRRJ4GY3V1K0XDS49SZ5S: the program can also come from `-c`, not only from a
  // script file. A file the command names is then still data: when readBounded confirms SQLite
  // magic (isSqliteData) and the file is not executed as the program, the body scan is skipped.
  // The skip needs the whole program text visible and provably unable to run the file's bytes:
  // no dynamic-exec words in the `-c` body, no shell variable or command substitution in it, and
  // the file not fed in via stdin, process substitution, or another segment of the same command.
  // Anything not provably safe (including a missing or opaque `-c` body) keeps the old scan.
  const dashCBody = python && script === '-c' ? words[scriptIndex + 1] : null;
  // Fleet-Task 01MAKJRRJ4GY3V1K0XDS49SZ5S: 動態執行字樣不給跳過；字樣表上移成模組層 DYNAMIC_EXEC_RE
  //（exec/spawn 當詞幹比對，其餘整字比對，不分大小寫）。
  const cmdText = String(fullCommand || '');
  const dashCAt = cmdText.indexOf(segment);
  const dashCOtherText = dashCAt >= 0 ? cmdText.slice(0, dashCAt) + cmdText.slice(dashCAt + segment.length) : '';
  const dataArg = (p) => {
    if (stdinPaths.has(p) || /<\(/.test(segment)) return false;
    if (scriptReal) {
      try { return fs.realpathSync(p) !== scriptReal; } catch { return false; }
    }
    // execute/executemany/executescript 是 sqlite3 的方法：前面有點號且名稱完全相等時不算動態執行。
    if (!dashCBody || /[`$]/.test(dashCBody) ||
        DYNAMIC_EXEC_RE.test(dashCBody.replace(/\.(?:execute|executemany|executescript)\b/g, ' '))) return false;
    const rel = path.relative(cwd, p);
    const elsewhere = dashCOtherText.includes(p) ||
      (rel && rel !== '.' && !rel.startsWith('..') && dashCOtherText.includes(rel));
    return !elsewhere;
  };
  const ownData = ownTranscriptData(segment, here);
  const judged = files.filter((p) => {
    if (dropArgs.has(p)) return false;
    if (ownData.has(p)) return false;
    if (plainOut.has(p) && !alsoUsed.has(p)) return false;
    if (mentionOnlyDoc(p, here.followedText)) return false;
    return true;
  });
  const stageName = (stage) => path.basename(String((stage && stage[0]) || ''));
  const runsInput = (stage) => { const b = stageName(stage); return SHELLS.has(b) || INTERPRETERS.has(b) || b === 'source' || b === '.'; };
  const anyLaterExec = laterStages.some((stage) => runsInput(stage) && !neverRunsStdin(stage));
  const laterSafe = laterStages.every((stage) => HOOKS_READ_SAFE.has(stageName(stage)) && !commandRedefined(stageName(stage)));
  const segmentReader = HOOKS_READ_SAFE.has(words[0]) && !commandRedefined(words[0]) && !/\$\(|`|[<>]\(/.test(segment) && !leadWrap;
  const readSafeSegment = segmentReader && laterSafe;
  // git add/commit never runs the files it names; the one substitution accepted is the quoted
  // message heredoc, and only when the whole segment has that exact shape (GIT_HEREDOC_MESSAGE_RE).
  const dataSegment = readSafeSegment || (words[0] === 'git' && (words[1] === 'add' || words[1] === 'commit')
    && !commandRedefined('git') && !leadWrap
    && ((GIT_HEREDOC_MESSAGE_RE.test(segment) && !commandRedefined('cat')) || !/\$\(|`|[<>]\(/.test(segment)));
  if (cands.some((w) => INTERPRETERS.has(path.basename(w)) || path.basename(w) === 'ssh')) {
    // 只讀命令（grep、cat 這類）的樣式裡剛好有 ssh 這個字：不是在跑程式，寫入字樣只看命令本身。
    // A literal read-only first word with no substitution, process substitution or lead wrap
    // names its files as data even when the pattern itself contains an interpreter name or a
    // redirect character: skip both file-content judging loops below.
    const readerOnly = segmentReader && !runsInput(laterStages[0]);
    const dataPaths = redirectOnlyData(segment, ownData);
    const hit = textWriteDecision(segment, here, { outerText: readerOnly, dataPaths }); if (hit) return hit;
    if (!dataSegment && cands.some((w) => INTERPRETERS.has(path.basename(w)))) for (const p of judged) {
      const content = readBounded(p, { dataArg: dataArg(p) }); if (content === null) continue;
      const hit = withFileJudgment(p, content, () => textWriteDecision(content, here, { jsComments: !/^#!\s*\S*\/(?:env\s+)?(?:ba|z)?sh\b/.test(content) && (cands.some((w) => path.basename(w) === 'node') || /^#!\s*\S*\/(?:env\s+)?node\b/.test(content)) }));
      if (hit) {
        if (!runnerRepinHint) runnerRepinHint = runnerPinDriftFiles(segment, cwd, runnerPins);
        return hit;
      }
    }
  }
  if (!anyLaterExec && !cands.some(isShell) && (!leadWrap || (groupedNonExec(segment) && !files.some((p) => targetDecision(p, here, { write: true }))))) return null;
  const toks = [...String(segment).matchAll(/[^\s<>|&;()'"`\\$]+/g)];
  const shellToks = toks.filter((m, i) => isShell(m[0], i));
  if (shellToks.length && shellToks.every((m) => /^\s+-n(?:\s|$)/.test(segment.slice(m.index + m[0].length)))) return null;
  // 同一支腳本不重複往下追，避免遞迴過深：key 含 cwd（相對路徑在不同 cwd 指到不同檔）與
  // 當下的 dotglob 狀態；看過且不淺於這次就不重判，較淺時要重判（深處跳過的展開淺處才判得出來）。
  if (dataSegment) return null;
  if (!here.scriptSeen) here.scriptSeen = new Map();
  for (const p of judged) {
    const nextDepth = Math.min(depth + 1, 4);
    const key = `${p}\0${cwd}\0${cmdDotglob ? 1 : 0}`;
    const seenAt = here.scriptSeen.get(key);
    if (seenAt !== undefined && seenAt <= nextDepth) continue;
    const content = readBounded(p, { dataArg: dataArg(p) }); if (content === null) continue;
    here.scriptSeen.set(key, nextDepth);
    // followedText 只在整條指令就是一個子 shell 跑單一 node 稿、且跟讀的正是那支稿時帶下去；
    // 更深層的跟讀與其他任何指令形狀一律清掉，照原判。
    const wrapped = depth === 0 ? WRAPPED_NODE_RE.exec(String(fullCommand || '')) : null;
    const nodeRun = !!wrapped && expand(wrapped[1], cwd) === p;
    const hit = withFileJudgment(p, content, () => bashDecision(content, { ...here, scriptPath: p, scriptLines: content.split('\n').length, followedText: nodeRun ? content : null }, nextDepth, deadline));
    if (hit) {
      if (!runnerRepinHint) runnerRepinHint = runnerPinDriftFiles(segment, cwd, runnerPins);
      return hit;
    }
  }
  return null;
}
// 01MAHJ9DHE0ZHNA2NJV09P8M1R: the cd-into-own-memory exception is a FIXED SHAPE — any doubt fails closed to
// enter-and-block. The segments up to and including the target cd are each exactly `cd <word>` (word
// `~?[A-Za-z0-9_.\/-]+`, no `..`, no leading `-`); after it, segments join only on `&&`/`;`/newline/`|` and
// are led by a plain reader (no printf/stat); every word is a plain word (no `..`), a whole `*` or `*.ext`,
// a quoted literal without `$`/backtick/backslash/newline/quote, or a single-dash option (grep bars f/r/R) —
// any `--` word bars the shape; a redirect is `>`/`>>` plus a bare filename (no `/`, no `..`); a heredoc is
// only a quoted `<<'word'` right after `cat`, one per segment — `<<-`, `<<<`, `<`, `2>`, `&>` and a second
// cd bar the exception. The memory test also accepts the link-resolved
// `projects/<hash>/memory`, requires `p/MEMORY.md` to pass the full-path read
// decision, and requires `p` (walked, capped at 5,000 entries) to hold no symlink.
const CD_OWN_READERS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'echo']);
const CD_OWN_FILE_RE = /^[A-Za-z0-9_.-]+$/;
// The cd target has no symlink at or below it (files or dirs); unreadable, unwalkable or
// over 5,000 entries fail closed — any link under a cd'd memory dir would let a relative
// word escape it, which the fixed shape below cannot see.
function memoryDirHasSymlink(dir) {
  let count = 0;
  const stack = [dir];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
    for (const e of entries) {
      if (++count > 5000) return true;
      if (e.isSymbolicLink()) return true;
      if (e.isDirectory()) stack.push(path.join(dir, e.name));
    }
  }
  return false;
}
function cdOwnReadFixedShape(p, payload, command, depth, parts, si) {
  if (depth !== 0) return false;
  const roots = ownProjectRoots(payload);
  // Own-memory test in both spellings: the seat config's literal `projects/<hash>/memory`
  // and its link-resolved form (a `projects` symlink makes `p` land under the default
  // config while `ownProjectRoots` stays literal).
  if (!roots.some((o) => [path.join(o, 'memory'), realOrLexical(path.join(o, 'memory'))]
    .some((m) => p === m || p.startsWith(m + path.sep)))) return false;
  // Same bar as a full-path read of a file under `p`: if the guard would deny
  // `p/MEMORY.md`, the cd exception does not apply (redline accounts included).
  if (targetDecision(path.join(p, 'MEMORY.md'), payload)) return false;
  if (memoryDirHasSymlink(p)) return false;
  for (const s of parts.slice(0, si + 1)) {
    const w = rawWords(s.text);
    if (w.length !== 2 || w[0] !== 'cd' || !/^~?[A-Za-z0-9_.\/-]+$/.test(w[1]) || w[1].includes('..') || w[1].startsWith('-')) return false;
  }
  let after = command.slice(parts[si].end);
  for (const s of heredocBodySpans(after).sort((a, b) => b.start - a.start)) {
    const term = after.indexOf('\n', s.end);
    after = after.slice(0, s.start) + '\n' + after.slice(term < 0 ? after.length : term + 1);
  }
  const rest = splitCommandsWithSeps(after);
  for (let i = 0; i < rest.length; i++) {
    const seg = rest[i];
    const sep = i === 0 ? parts[si].sep : rest[i - 1].sep;
    const sepAt = i === 0 ? 0 : rest[i - 1].end;
    if (!/^[;&|\n]$/.test(sep)
      || (sep === '&' && after[sepAt + 1] !== '&') || (sep === '|' && after[sepAt + 1] === '|')) return false;
    const w = rawWords(seg.text);
    if (!CD_OWN_READERS.has(w[0])) return false;
    let hdoc = 0;
    for (let k = 1; k < w.length; k++) {
      const t = w[k];
      if (/^<<(['"])[A-Za-z0-9_]+\1$/.test(t)) { if (w[0] !== 'cat' || ++hdoc > 1) return false; continue; }
      if (/^[<&]/.test(t) || t.startsWith('--')) return false;
      if (/^>>?$/.test(t)) { const f = w[k + 1] || ''; if (!CD_OWN_FILE_RE.test(f) || f.includes('..')) return false; k++; continue; }
      if (t.startsWith('>')) { const f = t[1] === '>' ? t.slice(2) : t.slice(1); if (!CD_OWN_FILE_RE.test(f) || f.includes('..')) return false; continue; }
      if (t.startsWith('-')) { if (!/^-[A-Za-z0-9]+$/.test(t) || (w[0] === 'grep' && /[fRr]/.test(t))) return false; continue; }
      if (/^[A-Za-z0-9_.:,=+@%\/-]+$/.test(t) && !t.includes('..')) continue;
      if (/^\*(\.[A-Za-z0-9]+)?$/.test(t)) continue;
      const q = /^(['"])([^\n]*)\1$/.exec(t);
      if (q && !/[$`\\'"]/.test(q[2])) {
        if (q[2].startsWith('-') && w[0] !== 'echo') return false;
        if (q[2].includes('..') && w[0] !== 'echo') return false;
        continue;
      }
      return false;
    }
  }
  return true;
}
// sha256 of scripts/measure-session-usage.js; update in the same commit as any change to it.
const MEASURE_USAGE_SCRIPT_SHA256 = '40b4888a2e90f99a14d7ba591279b2865dbb61125d928212175db39560ffcb04';
// Update the pin in the same commit as the registered counter.
const COUNTER_PINS = Object.freeze({
  'seat-ctx': 'f3ee35cad073c99844dcca746a16579784c02ff95f119f439112a6dbec635f4a',
});

// 送測腳本：只把參數送到遠端閘門，不在本機執行。改了腳本就要在同一次更新這裡。
// Separate from COUNTER_PINS on purpose: the registered-counter check must never see these digests.
const RUNNER_PINS = Object.freeze([
  { namePrefix: 'gate-run-',
    script: 'f171bdb7dbc7182c7f32bf6b70115a599e21fafe4f339ed0d9700b589b2049db',
    libs: { 'lib/gate-host.sh': 'fb1b9db3f889b357dfcfb00a2067af3c759db11eb9f0ad0cc85046a4cab259fa' } },
]);

// The script is a regular file (lstat, not a link) whose content sha256 equals one entry's
// `script`, and every file of that entry's `libs` (paths relative to the script's directory)
// is a regular file with the same sha256. Any error returns null.
function matchRunnerPin(scriptPath, pins) {
  try {
    if (typeof scriptPath !== 'string' || !scriptPath) return null;
    if (!fs.lstatSync(scriptPath).isFile()) return null;
    const sha = (file) => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const digest = sha(scriptPath);
    for (const pin of Array.isArray(pins) ? pins : []) {
      if (!pin || pin.script !== digest) continue;
      const dir = path.dirname(scriptPath);
      let ok = true;
      for (const [rel, want] of Object.entries(pin.libs || {})) {
        const file = path.join(dir, String(rel));
        if (!fs.lstatSync(file).isFile() || sha(file) !== want) { ok = false; break; }
      }
      if (ok) return pin;
    }
    return null;
  } catch { return null; }
}
function pinnedRunner(scriptPath, pins) { return matchRunnerPin(scriptPath, pins) !== null; }

// 01MATMAXSKJW23Q3356C76WXA7 guardpin2: when a command is blocked anyway and the block reason
// came from a file redirectScriptDecision() read, and the segment calls a registered runner
// script by a LITERAL path whose basename starts with some pin's `namePrefix` and ends with
// `.sh` while that pin's script or one of its libs no longer matches (sha256 differs, or the
// lib is gone), the deny replaces its reason sentence with the re-pin instruction below. A pin
// without `namePrefix` (or with an empty one) never joins the match. `namePrefix` only ever
// decides what is printed: allow is decided by content fingerprints alone (matchRunnerPin),
// never by `namePrefix`.
let runnerRepinHint = null;
function runnerPinDriftFiles(segment, cwd, pins) {
  try {
    const list = (Array.isArray(pins) ? pins : []).filter((p) => p && p.namePrefix);
    if (!list.length) return null;
    const sha = (f) => require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    for (const raw of redirAwareWords(String(segment))) {
      const word = raw.replace(/^['"]|['"]$/g, '');
      if (!word || /[`$<>\\]/.test(word)) continue;
      if (!word.includes('/') && !word.startsWith('.')) continue;
      const pin = list.find((p) => {
        const base = path.basename(word);
        const prefix = String(p.namePrefix);
        return base.startsWith(prefix) && base.endsWith('.sh');
      });
      if (!pin) continue;
      const drift = [];
      const scriptPath = expand(word, cwd);
      try { if (fs.lstatSync(scriptPath).isFile() && sha(scriptPath) !== pin.script) drift.push(word); } catch { /* script gone: not listed */ }
      const dir = path.dirname(word);
      for (const [rel, want] of Object.entries(pin.libs || {})) {
        const shown = dir === '.' ? String(rel) : path.join(dir, String(rel));
        let ok = false;
        try { const file = expand(shown, cwd); ok = fs.lstatSync(file).isFile() && sha(file) === want; } catch { ok = false; }
        if (!ok) drift.push(shown);
      }
      return drift.length ? drift : null;
    }
    return null;
  } catch { return null; }
}
function runnerRepinPhrase(files) {
  return `送測腳本改過了，請更新守門裡的指紋：${files.join('、')}（hooks/claude-home-read-guard.js 的 RUNNER_PINS）`;
}

// 送測腳本例外 (pinned-runner exception): the registered script only hands its arguments to the
// remote gate, so after a single `$VAR` argument the `tests/*.bats` files are data, not programs.
// Applies only when the whole command also shows no way to change the environment or the script
// itself before the run. Every check reads the WHOLE command text: words inside quotes or heredoc
// bodies count too (no parsing — any doubt bars the exception). Fingerprints come only from the
// pins argument (never the environment).
const RUNNER_VAR_RAW_RE = /^"?\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})"?$/;
const RUNNER_BATS_RE = /^tests\/[A-Za-z0-9._-]+\.bats$/;
const RUNNER_ASSIGN_RE = /(?<![A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_]*)(\+?)=([^ \t\n;&|<>()]*)/g;
const RUNNER_ASSIGN_BAR = /^(?:PATH|HOME|ENV|BASH_ENV|IFS|SHELLOPTS|BASHOPTS)$/;
const RUNNER_ASSIGN_BAR_PREFIX = /^(?:LD_|BASH_FUNC|PYTHON|GIT_|SSH_)/;
const RUNNER_WORD_BARS = [
  /\bexport\b/, /\bdeclare\b/, /\btypeset\b/, /\balias\b/,
  /\bset\s+-[A-Za-z]*a[A-Za-z]*(?=[\s;|&)]|$)/, /\bset\s+-o\s+allexport\b/,
  /\bsource\b/, /\beval\b/, /\bfunction\b/,
  /[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)/,
  /(^|[\s|;&(<])\.(?=[\s|;&)>]|$)/,
];
function runnerDataArgs(scriptRaw, args, argRaws, cwd, fullCommand, pins) {
  try {
    if (!fullCommand || !scriptRaw) return [];
    // The first non-option argument must be exactly one variable; every other argument must be a
    // literal tests/*.bats file (at least one). Options, other paths, anything with `$`: no.
    let at = -1;
    for (let i = 0; i < args.length; i++) if (args[i] && !args[i].startsWith('-')) { at = i; break; }
    if (at < 0) return [];
    if (!RUNNER_VAR_RAW_RE.test(argRaws[at] || '')) return [];
    const bats = [];
    for (let i = 0; i < args.length; i++) {
      if (i === at) continue;
      if (!args[i] || !RUNNER_BATS_RE.test(args[i])) return [];
      bats.push(args[i]);
    }
    if (!bats.length) return [];
    // lstat the script AS NAMED: expand() resolves links, so the directory part is resolved
    // (cwd may sit under links) while the final component stays lexical — a symlinked script
    // is then not the pinned regular file.
    const scriptDir = expand(path.dirname(scriptRaw), cwd);
    const scriptPath = path.join(scriptDir, path.basename(scriptRaw));
    const pin = matchRunnerPin(scriptPath, pins);
    if (!pin) return [];
    for (const bar of RUNNER_WORD_BARS) if (bar.test(fullCommand)) return [];
    for (const m of fullCommand.matchAll(RUNNER_ASSIGN_RE)) {
      const name = m[1];
      if (RUNNER_ASSIGN_BAR.test(name) || RUNNER_ASSIGN_BAR_PREFIX.test(name)) return [];
      if (name.startsWith('GATE_') && !/^[0-9]+$/.test(m[3])) return [];
    }
    // The script basename may appear once in the whole command and no libs basename at all:
    // an edit-then-run of the same script in one command is not this exception.
    const countOf = (name) => fullCommand.split(name).length - 1;
    const scriptBase = path.basename(scriptRaw);
    if (!scriptBase || countOf(scriptBase) !== 1) return [];
    for (const rel of Object.keys(pin.libs || {})) {
      const base = path.basename(String(rel));
      if (base && countOf(base) !== 0) return [];
    }
    // Returned paths go through expand() as usual; one that lands in a protected config dir —
    // literally or through a symlink — is not returned (it stays a program to be judged).
    const homes = protectedHomes();
    const cfgDirs = protectedConfigDirs(homes);
    const out = [];
    for (const a of bats) {
      const p = expand(a, cwd);
      if (configRoot(path.normalize(p), homes, cfgDirs) || configRoot(realOrLexical(p), homes, cfgDirs)) continue;
      out.push(p);
    }
    return out;
  } catch { return []; }
}

function registeredCounter(command, scriptPath, payload, pins) {
  // guardTokens tolerates subshell delimiters and output operators for other callers.
  if (/[()\r\n;&|<>$`\\*?{}[\]]/.test(command)) return false;
  const tokens = guardTokens(command);
  if (!tokens || tokens.some(t => t.op)) return false;
  const [node, script, ...args] = tokens.map(t => t.value);
  if (node !== 'node' || script !== scriptPath || !path.isAbsolute(script)) return false;

  const files = [];
  let recentDays = null;
  let hasHours = false, hasDays = false, hasPrimary = false;
  for (let i = args[0] === 'unused' ? 1 : 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--line' || flag === '--json') continue;
    if (flag === '--transcripts' || flag === '--also-transcripts') {
      if (flag === '--transcripts') hasPrimary = true;
      const value = args[++i];
      if (!value || !path.isAbsolute(value) || !value.endsWith('.jsonl')) return false;
      files.push(value);
    } else if (flag === '--recent-days') {
      if (recentDays !== null) return false;
      const value = args[++i];
      if (!value || !/^[1-9][0-9]?$/.test(value) || Number(value) > 30) return false;
      recentDays = value;
    } else if (['--seat', '--hours', '--days', '--now'].includes(flag)) {
      if (flag === '--hours') hasHours = true;
      if (flag === '--days') hasDays = true;
      const value = args[++i];
      if (!value || value.startsWith('--') || !/^[A-Za-z0-9._-]+$/.test(value)) return false;
    } else return false;
  }
  if (recentDays !== null) {
    if (files.length || hasHours || hasDays) return false;
    // Seat project dir from this session's own transcript_path only, never cwd/env.
    try {
      const tp = payload?.transcript_path;
      if (typeof tp !== 'string' || !path.isAbsolute(tp) || !tp.endsWith('.jsonl')) return false;
      if (!fs.lstatSync(tp).isFile() || fs.lstatSync(tp).isSymbolicLink()) return false;
      const realTp = fs.realpathSync(tp);
      if (path.basename(path.dirname(path.dirname(realTp))) !== 'projects') return false;
      if (payload.session_id && payload.session_id !== path.basename(tp, '.jsonl')) return false;
    } catch { return false; }
  } else {
    if (!files.length || !hasPrimary) return false;
  }
  try {
    if (!recentDays && files.length >= 2) {
      const tp = payload?.transcript_path;
      if (typeof tp !== 'string' || !path.isAbsolute(tp) || !tp.endsWith('.jsonl')) return false;
      if (!fs.lstatSync(tp).isFile() || fs.lstatSync(tp).isSymbolicLink()) return false;
      const realTp = fs.realpathSync(tp);
      const dir = path.dirname(realTp);
      if (path.basename(path.dirname(dir)) !== 'projects') return false;
      if (payload.session_id && payload.session_id !== path.basename(tp, '.jsonl')) return false;
      for (const file of files) {
        const real = fs.realpathSync(file);
        if (!real.endsWith('.jsonl') || !fs.statSync(real).isFile()) return false;
        // Strict shapes: <dir>/<name>.jsonl or <dir>/<session>/subagents/agent-<name>.jsonl
        const rel = path.relative(dir, real);
        const parts = rel.split(path.sep);
        const ok = !rel.startsWith('..' + path.sep) && rel !== '..'
          && (parts.length === 1 || (parts.length === 3 && parts[1] === 'subagents' && parts[2].startsWith('agent-')));
        if (!ok) return false;
      }
    } else if (!recentDays) {
      const real = fs.realpathSync(files[0]);
      if (!real.endsWith('.jsonl') || !ownProjectRel(real, payload) || !fs.statSync(real).isFile()) return false;
    }
    if (!fs.lstatSync(script).isFile()) return false;
    const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(script)).digest('hex');
    return Object.values(pins).includes(digest);
  } catch { return false; }
}

function pinnedCounterDigest(scriptPath, pins) {
  try {
    if (!fs.lstatSync(scriptPath).isFile()) return false;
    const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(scriptPath)).digest('hex');
    return Object.values(pins || {}).includes(digest);
  } catch { return false; }
}
// A `node <script>` invocation in one segment: returns { script, prefixed } or null.
function nodeScriptInvocation(segment) {
  const ws = words(segment);
  let i = 0; let prefixed = false;
  while (i < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) { prefixed = true; i++; }
  if (i >= ws.length) return null;
  if (path.basename(ws[i]) === 'env') {
    prefixed = true; i++;
    while (i < ws.length && ws[i].startsWith('-') && ws[i] !== '--') {
      const opt = ws[i++];
      if (opt === '-u' || opt === '--unset' || opt === '-C' || opt === '--chdir') i++;
    }
    if (ws[i] === '--') i++;
    while (i < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) i++;
  }
  if (i >= ws.length || path.basename(ws[i]) !== 'node') return null;
  const script = ws[i + 1];
  return script ? { script, prefixed } : null;
}
function priorEnvSegment(segment) {
  const ws = words(segment);
  if (!ws.length) return false;
  const rest = ws[0] === 'export' || ws[0] === 'local' || ws[0] === 'declare' ? ws.slice(1) : ws;
  return rest.length > 0 && rest.every((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
}
function envPrefixedPinnedCounter(command, scriptPath, pins) {
  if (!scriptPath || !pinnedCounterDigest(scriptPath, pins)) return false;
  const parts = splitCommandsWithSeps(String(command || ''));
  for (let si = 0; si < parts.length; si++) {
    const inv = nodeScriptInvocation(parts[si].text);
    if (!inv) continue;
    if (!path.isAbsolute(inv.script) || path.normalize(inv.script) !== path.normalize(scriptPath)) continue;
    if (inv.prefixed) return true;
    if (parts.slice(0, si).some((p) => priorEnvSegment(p.text))) return true;
  }
  return false;
}

// 01MAKQK7M6B8X0KF897WM3HM6Q（PM 01MB03AV71）：引號界定的 heredoc 寫 .md/.txt 任務書時，內文的反引號不會展開。
// 只認固定形狀：整行 `cat > <path>.md|.txt <<'WORD'`，反引號裡只有一個 .md/.txt 路徑；其他一律照舊判。
const isDocMention = (text) => /^[\w./-]+\.(?:md|txt)$/.test(text) && !text.includes('..') && !text.includes('.claude');
function briefBodies(command) {
  const src = String(command || '');
  const bodies = [];
  const briefOpener = "cat > (?:\\$[A-Za-z_]\\w*\\/|[\\w./-]*\\/)?[\\w.-]+\\.(?:md|txt) <<'([A-Za-z_]+)'";
  const open = new RegExp(`^${briefOpener}\n`, 'gm');
  for (let m; (m = open.exec(src));) {
    const from = m.index + m[0].length;
    const close = new RegExp(`^${m[1]}$`, 'm').exec(src.slice(from));
    if (!close) break;
    bodies.push([from, from + close.index, m[1]]);
    open.lastIndex = from + close.index;
  }
  // 寫出的任務書若可能被當腳本跑（bash b.md、. b.md、< b.md、管線、BASH_ENV），就不放行：
  // 內文以外只認整行的任務書開頭行（別的 heredoc、接在 `; ` 後的開頭都不認，否則可藏住假開頭），
  // 以及簡單賦值、收尾字、bash <x>.sh 參數、cat <檔>。
  let rest = '';
  let at = 0;
  for (const [a, b] of bodies) { rest += src.slice(at, a); at = b; }
  rest += src.slice(at);
  const tok = '(?:\\$[A-Za-z_]\\w*(?:/[\\w./-]+)?|[\\w./-]+)';
  const plain = new RegExp(`^(?:[A-Z]{1,3}=[\\w./-]+|cat ${tok}`
    + `|bash (?:\\$[A-Za-z_]\\w*/|[\\w./-]*/)?[\\w.-]+\\.sh(?: ${tok})*(?: > ${tok}(?: 2>&1)?)?)$`);
  const words = new Set(bodies.map((b) => b[2]));
  const opener = new RegExp(`^${briefOpener}$`);
  const listed = rest.split('\n').every((line) => opener.test(line)
    || line.split('; ').every((s) => s === '' || words.has(s) || plain.test(s)));
  return listed ? bodies : [];
}

// 01MB1KJT66ST7SR1BK6W7555DJ: fd -x/-X/--exec/--exec-batch runs its command on every
// match, so a search rooted in a protected home reads pool files even when no literal
// protected path appears. Deny-only layer: pre-flag operands that resolve into a
// protected home, or a search root (explicit path operand, else cwd) inside a
// protected home combined with a read command in the exec string.
function fdExecHit(ws, payload, cwd, homes) {
  const args = ws.slice(1);
  let flagIdx = -1; let attached = null; let endOptions = false;
  const FD_VALUE_SHORT = new Set(['d', 't', 'e', 'E', 'c', 'm', 'j', 'S']);
  const FD_VALUE_LONG = new Set(['max-depth', 'depth', 'type', 'extension', 'color', 'threads', 'min-depth', 'base-directory', 'changed-within', 'exclude', 'max-results', 'max-count', 'min-size', 'size', 'exact-size', 'ignore-file', 'search-path', 'and', 'or', 'format', 'path-separator']);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOptions && a === '--') { endOptions = true; continue; }
    if (!endOptions && (a === '--exec' || a === '--exec-batch')) { flagIdx = i; break; }
    if (!endOptions && (a.startsWith('--exec=') || a.startsWith('--exec-batch='))) { flagIdx = i; attached = a.slice(a.indexOf('=') + 1); break; }
    if (!endOptions && /^-[^-]/.test(a)) {
      // Walk the cluster left to right: a value-taking short option swallows
      // the rest of the cluster as its attached value (`-ex` = -e x), so an
      // x/X after it is data, not an exec flag; only a bare x/X char is one.
      const cluster = a.slice(1);
      for (let n = 0; n < cluster.length; n++) {
        const ch = cluster[n];
        if (FD_VALUE_SHORT.has(ch)) {
          if (n === cluster.length - 1) i++; // value is the next argument
          break;
        }
        if (ch === 'x' || ch === 'X') { flagIdx = i; attached = cluster.slice(n + 1) || null; break; }
      }
      if (flagIdx >= 0) break;
    }
  }
  if (flagIdx < 0) return null;
  const execTokens = [];
  if (attached) execTokens.push(attached);
  for (let i = flagIdx + 1; i < args.length; i++) {
    if (args[i] === ';' || args[i] === '+') break;
    execTokens.push(args[i]);
  }
  const execCmd = execTokens.length ? path.basename(execTokens[0]) : '';
  const isProtected = (raw) => {
    const p = expand(raw, cwd);
    if (ancestorOfHome(p, homes)) return p;
    for (const h of homes) { const rh = realOrLexical(h); if (p === rh || p.startsWith(rh + path.sep)) return p; }
    if (targetDecision(p, payload, { resolved: true })) return p;
    return null;
  };
  // Pre-flag operands, skipping values of options that take them. An
  // explicit --search-path (attached or separate) names the search root.
  const operands = [];
  let searchPath = null;
  endOptions = false;
  for (let i = 0; i < flagIdx; i++) {
    const a = args[i];
    if (!endOptions && a === '--') { endOptions = true; continue; }
    if (!endOptions && a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = a.slice(2, eq < 0 ? undefined : eq);
      if (name === 'search-path') { searchPath = eq >= 0 ? a.slice(eq + 1) : args[++i]; continue; }
      if (FD_VALUE_LONG.has(name) && eq < 0) i++;
      continue;
    }
    if (!endOptions && /^-[^-]/.test(a)) {
      // Walk the cluster: a value-taking short option at the end consumes
      // the next argument as its value; an attached value stays in-cluster.
      const cluster = a.slice(1);
      for (let n = 0; n < cluster.length; n++) {
        if (FD_VALUE_SHORT.has(cluster[n])) {
          if (n === cluster.length - 1) i++;
          break;
        }
      }
      continue;
    }
    if (!a.startsWith('-') || a === '-') operands.push(a);
  }
  // fd takes at most one path after the pattern, so only the last operand
  // before the exec flag can be the search root; earlier operands are the
  // pattern filter, which fd never opens as a path. Judging just the last
  // operand keeps an unrecognized option value from becoming a search root.
  const searchRoot = searchPath || (operands.length > 1 ? operands[operands.length - 1] : null);
  if (!READ_COMMANDS.has(execCmd)) return null;
  const root = searchRoot || cwd;
  const hit = isProtected(root);
  return hit;
}

// Values known at each segment. A straight-line command (no control flow, grouping or here-doc) that assigns a
// name again gets per-segment values, so a replaced value no longer counts; anything else keeps every value seen.
// Without a loop, function or trap nothing runs twice or later than written, so a name first assigned in a later
// segment is still unset in this one.
const FLOW_WORD_RE = /^(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|select|function|!)(?:\s|$)/;
const ASSIGN_ONLY_RE = /^(?:(?:export|readonly|declare|typeset)\s+)?(?:[A-Za-z_]\w*=(?:"[^"`]*"|'[^']*'|[^\s"'`\\])*(?:\s+|$))+$/;
// `NAME=value command`: the value reaches that command only. 'run' when the command may itself run shell text that
// reads it, 'plain' when it cannot, null when the assignment stays (no command word, a redirect, export, a value
// this pattern does not read).
const TEMP_ASSIGN_RE = /^\s*(?:(?:do|then|else|\{)\s+)*(?:[A-Za-z_]\w*=(?:"[^"`]*"|'[^']*'|[^\s"'`\\()])*\s+)+(\S+)/;
function tempAssignKind(segment) {
  const word = TEMP_ASSIGN_RE.exec(segment)?.[1];
  if (!word || /^(?:\d*[<>&]|#|[A-Za-z_]\w*\+?=|(?:export|readonly|declare|typeset|local)$)/.test(word)) return null;
  return !/^[A-Za-z][\w-]*$/.test(word) || SHELLS.has(word)
    || /^(?:eval|source|env|command|builtin|exec|sudo|nohup|timeout|nice|xargs|time|setsid|stdbuf)$/.test(word) ? 'run' : 'plain';
}
// A name changed by anything other than a plain `NAME=value` (unset, read, an append, an array element, ...) has a
// value this module does not follow, so it is never substituted: the text is then judged as written.
const REBIND_RE = /(?<![\w$])(?:(?:unset|read|mapfile|readarray|getopts|let|printf[ \t]+-v)[ \t]+([^;&|<>\n]*)|([A-Za-z_]\w*)(?:\+=|\[[^\]\n]{0,64}\]\+?=))/g;
function literalVarsBySegment(command, parts, given, inherited) {
  const at = literalVarsFollowed(command, parts, given, inherited);
  const gone = new Set([...String(command).matchAll(REBIND_RE)].flatMap((m) => (m[2] ? [m[2]] : m[1].match(/[A-Za-z_]\w*/g) || [])));
  if (!gone.size) return at;
  return (i) => new Map([...at(i)].filter(([name]) => !gone.has(name)));
}
function literalVarsFollowed(command, parts, given, inherited) {
  const repeats = /(?:^|[\s;&|({])(?:for|while|until|select|function|trap|eval)\s|\(\s*\)/.test(command);
  const temp = given.map((s) => (repeats ? null : tempAssignKind(s)));
  const lasting = literalVarsLasting(command, parts, given, given.map((s, i) => (temp[i] ? '' : s)), inherited, repeats);
  return (i) => (temp[i] === 'run' ? collectLiteralVars([given[i]], lasting(i)) : lasting(i));
}
function literalVarsLasting(command, parts, given, segments, inherited, repeats) {
  const all = collectLiteralVars(segments, inherited);
  const first = new Map();
  segments.forEach((s, i) => { for (const m of s.matchAll(/([A-Za-z_]\w*)\+?=/g)) if (!first.has(m[1])) first.set(m[1], i); });
  const every = repeats ? () => all : (i) => {
    const later = [...given[i].matchAll(/\$\{?!?([A-Za-z_]\w*)/g)].map((m) => m[1]).filter((n) => first.get(n) > i && !inherited?.has(n));
    if (!later.length) return all;
    const vars = new Map(all);
    for (const n of later) vars.delete(n);
    return vars;
  };
  if (segments.length > 200 || /<</.test(command) || given.some((s) => FLOW_WORD_RE.test(s)) || /[(){}]/.test(command.replace(/\$\{[^{}]*\}/g, ''))) return every;
  const names = segments.flatMap((s) => (ASSIGN_ONLY_RE.test(s) ? [...s.matchAll(/(?:^|\s)([A-Za-z_]\w*)=/g)].map((m) => m[1]) : []));
  if (new Set(names).size === names.length && !names.some((n) => inherited?.has(n))) return every;
  const opAfter = (i) => { const op = command.slice(parts[i].end, parts[i].end + 2); return op === '&&' ? op : parts[i].sep; };
  const at = []; let running = inherited || new Map(); let sure = false;
  for (let i = 0; i < segments.length; i++) {
    const prev = i ? opAfter(i - 1) : ';';
    const next = opAfter(i);
    sure = ASSIGN_ONLY_RE.test(segments[i]) && (prev === ';' || prev === '\n' || (prev === '&&' && (sure))) && ['', ';', '\n', '&&'].includes(next);
    if (segments[i].includes('=')) running = collectLiteralVars([segments[i]], running, { replace: sure });
    at.push(running);
  }
  return (i) => at[i];
}
// 01MB2472W6: re-judge an arg after literal-variable substitution. Only ever adds a
// denial, and only when the ordinary judgment missed it and the arg still has a `$`.
function literalVarSubHit(arg, payload, cwd, homes, opts) {
  if (!currentLiteralVars || !currentLiteralVars.size || !String(arg).includes('$')) return null;
  for (const sub of substituteLiteralVars(String(arg), currentLiteralVars)) {
    if (sub === arg || sub.includes('UNKNOWN')) continue;
    if (/\$(?!\{?HOME\b)/.test(sub)) continue;
    for (const variant of expandArgVariants(sub)) {
      const globWord = HAS_GLOB.test(variant) && !literalBracesOnly(variant);
      const target = globWord
        ? (globReachesConfig(variant, cwd, homes, { ...payload, cwd }, opts) ? expand(variant, cwd) : null)
        : targetDecision(variant, { ...payload, cwd }, opts);
      if (target) { if (!deniedTrigger.has(target)) deniedTrigger.set(target, arg); return target; }
    }
  }
  return null;
}

function bashDecision(command, payload, depth = 0, deadline = Date.now() + GLOB_EXPAND_TIMEOUT_MS, forceComposed = false, pins = COUNTER_PINS, runnerPins = RUNNER_PINS) {
  // Measure-session-usage fixed shape (PM 01MB1SYP): only `node scripts/measure-session-usage.js`
  // (relative to the caller's cwd) with zero or one bare path argument may read a session file —
  // the script prints model/timestamp/token counts only. Any widened variant (a flag such as
  // --dump/--text, a quoted/glob/metacharacter argument, extra commands) is denied outright.
  if (depth === 0) {
    let rules = null;
    try { rules = require('../scripts/lib/bash-launch-rules.js'); } catch { /* staged copy without scripts/lib: fail closed below */ }
    if (!rules) {
      if (/^node\s+scripts\/measure-session-usage\.js(?:\s|$)/.test(String(command || '')))
        return path.join(payload.cwd || process.cwd(), 'scripts', 'measure-session-usage.js');
    } else if (rules.isMeasureUsageInvocation(command)) {
      // Pin the trusted script by content hash (same pattern as COUNTER_PINS): a different
      // regular file sitting at the cwd-relative path must not inherit the exception.
      const scriptPath = path.join(payload.cwd || process.cwd(), 'scripts', 'measure-session-usage.js');
      try {
        if (fs.lstatSync(scriptPath).isFile()
          && require('node:crypto').createHash('sha256').update(fs.readFileSync(scriptPath)).digest('hex') === MEASURE_USAGE_SCRIPT_SHA256) return null;
      } catch { /* fall through to deny */ }
      return scriptPath;
    } else if (rules.isMeasureUsageAttempt(command)) return path.join(payload.cwd || process.cwd(), 'scripts', 'measure-session-usage.js');
  }
  // 01MAHJ9DHE0ZHNA2NJV09P8M1R: the own project is decided by the tool call's starting payload
  // (CLAUDE_PROJECT_DIR and the cwd it started with), never by a cd inside the command. Nested
  // calls spread this payload, so the stamp survives every depth.
  if (payload.baseCwd === undefined) payload.baseCwd = payload.cwd || process.cwd();
  // Latch dotglob from the outer text before judging substitutions, so a glob inside $(...) sees it.
  if (depth === 0) { cmdDotglob = false; cfgDirVars.clear(); literalVarValues.clear(); literalVarAmbiguous.clear(); varRhsByName.clear(); fnDefsAtDepth0 = null; payload.scriptSeen = new Map(); redefinedNames = new Set(); }
  noteRedefinitions(String(command || ''));
  if (dotglobOn(command)) cmdDotglob = true;
  collectCfgDirVars(command);
  collectLiteralVarValues(command);
  // Function bodies defined in THIS text, collected once: a call of the name is re-judged against its body
  // (grok review fn-consumer-skips-pattern, 01MA2PNGPK87CS0JBGD2CXVKJ3). Definitions do not run, so the
  // definition segment itself is skipped; the body is judged at the call site, composed when a consumer
  // reads the call's output. Collected BEFORE the substitution pass: a `$(fn)` body is judged as its own
  // text and carries no definition, so the depth-0 latch (fnDefsAtDepth0) must already be set when the
  // pass recurses into it.
  // Pre-filter (hook-cpu): definitions only exist as `name()` or `function name`.
  const fnDefs = /\(\)|\bfunction\s+[A-Za-z_]/.test(String(command || '')) ? shellFunctionDefs(command) : new Map();
  if (depth === 0) fnDefsAtDepth0 = fnDefs;
  // Which substitutions are FUNCTION CALLS (`$(fn)`, a bare defined name): the body is re-judged from the
  // definition with the capture's own composition (an assignment capture stays uncomposed, a `cat $(fn)`
  // is composed), never through the forced-composed pass below (grok review fn-consumer-skips-pattern,
  // 01MA2PNGPK87CS0JBGD2CXVKJ3).
  const fnCallSubs = new Map();
  // Pre-filter (hook-cpu): no substitution opener, no substitutions to collect.
  const briefs = briefBodies(command);
  const subs = /`|\$\(|<\(|>\(/.test(String(command || '')) ? commandSubstitutions(command).filter((sub) => !(String(command)[sub.start] === '`' && isDocMention(sub.text)
    && briefs.some(([a, b]) => sub.start >= a && sub.end <= b))) : [];
  if (fnDefs.size) for (const sub of subs) {
    const name = sub.text.trim();
    if (fnDefs.has(name)) fnCallSubs.set(sub, name);
  }
  if (depth < 4) {
    // Pre-filter (hook-cpu): substitutions need `$(`, a backtick or `<(`/`>(`; without
    // one the whole pass is a no-op. `subs` is still computed above only when needed.
    const hasSub = /`|\$\(|<\(|>\(/.test(String(command || ''));
    // Commands inside $(...), backticks and <(...) run with their stdout consumed by the outer command: judged with composed=true.
    for (const sub of hasSub ? subs : []) {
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
    for (const body of /<</.test(String(command || '')) ? heredocBodies(command) : []) {
      const brief = briefs.some(([a, b]) => String(command).slice(a, b).trim() === body.trim());
      for (const sub of commandSubstitutions(body)) {
        if (brief && body[sub.start] === '`' && isDocMention(sub.text)) continue;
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
  const prevLiteralVars = currentLiteralVars;
  if (depth === 0) resetLiteralVarBudget();
  const literalVarsAt = literalVarsBySegment(command, parts, segments, prevLiteralVars);
  try {
  for (let si = 0; si < segments.length; si++) {
    const segment = segments[si];
    currentLiteralVars = literalVarsAt(si);
    // This command's OWN composition. `forceComposed` marks a substitution body whose output another command
    // reads; the recursion hands that body as the whole text, so it rides on its single segment there. It must
    // NOT spread to sibling segments of a larger command — that is the same whole-text mistake as testing the
    // joined text, in the other direction (01MA2PNGPK87CS0JBGD2CXVKJ3).
    const segComposed = forceComposed || composedAt[si];
    // A shell function DEFINITION leads the segment: the body does not run at definition time, so the
    // definition itself is never judged. The body is judged where a CALL consumes it — see the fn-consumer
    // block below (grok review fn-consumer-skips-pattern, 01MA2PNGPK87CS0JBGD2CXVKJ3).
    if (definesShellFunctions(words(segment))) continue;
    // words() keeps subshell delimiters attached to the wrapper and last operand.
    const invocation = /^\(\s*(?:\w+=\S+\s+)*setsid\s/.test(segment)
      ? segment.slice(1).replace(/\)$/, '') : segment;
    let ws = words(invocation); if (!ws.length) continue;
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
        // 01MAHJ9DHE0ZHNA2NJV09P8M1R 誤擋二: a cd into the own project's memory (or below) rides the
        // same read exception a full-path read already gets, instead of the enter-and-block; relative
        // paths after it keep the existing rules. The roots come from baseCwd, so a cd cannot switch
        // projects. No other exception is consulted here.
        const cdOwnRead = cdOwnReadFixedShape(p, payload, command, depth, parts, si);
        if (configRoot(p, homes) && !cdOwnRead) entered = p; else cwd = p;
        if (!hasRedir) continue;
      }
    }
    if (entered) return entered;
    for (let i = 0; i < ws.length; i++) {
      const token = ws[i];
      if (['<', '>', '>>', '>|', '&>', '&>>', '1>', '1>>', '2>', '2>>', '<<<'].includes(token) && ws[i + 1]) {
        const write = token !== '<' && token !== '<<<';
        const target = targetDecision(ws[i + 1], { ...payload, cwd }, { write, hooksRead: HOOKS_READ_SAFE.has(cmd) });
        if (target) return target;
        const subHit = literalVarSubHit(ws[i + 1], { ...payload, cwd }, cwd, homes, { write, hooksRead: HOOKS_READ_SAFE.has(cmd), deadline });
        if (subHit) return subHit;
      } else if (/^(?:&>>?|\d*>[>|]?|\d*<).+/.test(token)) {
        const m = token.match(/^(?:&>>?|\d*>[>|]?|\d*<)(.+)$/);
        if (m) { const write = token.includes('>'); const target = targetDecision(m[1], { ...payload, cwd }, { write, hooksRead: HOOKS_READ_SAFE.has(cmd) }); if (target) return target; const subHit = literalVarSubHit(m[1], { ...payload, cwd }, cwd, homes, { write, hooksRead: HOOKS_READ_SAFE.has(cmd), deadline }); if (subHit) return subHit; }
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
    const replacementAccepted = depth === 0 && textReplacementAccepted(command, cwd, here);
    if (!replacementAccepted && (/[<>]/.test(segment) || LEAD_WRAP_RE.test(segment) || /\$\(|`|\\\n/.test(segment))) {
      const laterStages = [];
      for (let j = si + 1; j < parts.length && parts[j - 1].sep === '|'; j++) {
        laterStages.push(words(parts[j].text));
      }
      const hit = redirectScriptDecision(segment, here, depth, deadline, command, runnerPins, laterStages);
      if (hit) return hit;
    }
    // Interpreter -c/-e bodies and ssh remote commands: a body that names the path and writes.
    // 讀取守門修正: a multiline -c/-e body is judged whole, including a read on a later line.
    // readhole1b: a single-line -c/-e body that opens or lists a literal protected path is a read
    // of that file (the body IS the program), judged with the same reads pass; a body that only
    // mentions the path (comment, printed string, data file) has no open/list and still passes.
    // 01MAKP7V4X40WFAHKSXPHECZT1: an ssh body is a remote shell script — every word in it runs —
    // so its read pass is unconditional; interpreter bodies keep the open/list gate (text that
    // only mentions a path is data, not a read).
    if (INTERPRETERS.has(cmd) || cmd === 'ssh') {
      const inline = ws.slice(1).join(' ');
      const readBody = cmd === 'ssh' || inline.includes('\n') || OPEN_BODY_HINT.test(inline);
      // 01MAKP7V4X40WFAHKSXPHECZT1：ssh 內文的讀取判定只看字面（sshInlineReadHit），不碰本機
      // 檔案系統；寫入字樣的判定（第一個 textWriteDecision(inline, here)）不變。
      const dataPaths = cmd === 'ssh' ? null : redirectOnlyData(segment, ownTranscriptData(segment, here));
      const hit = textWriteDecision(inline, here, { dataPaths })
        || (readBody ? (cmd === 'ssh' ? sshInlineReadHit(inline) : textWriteDecision(inline, here, { reads: true })) : null);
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
        // Fleet-Task 01MAKR2MQWD241R4T6S3KGD50Q: `cat 檔案 | bash`（python3/node 同）——檔案就是被
        // 執行的程式，不是資料：把檔案內文當程式判。只認「cat|head|tail + 單一文字檔」的生產者
        // 與「程式來自 stdin」的消費者（stdinProgram：裸 bash／python3、-、直譯器旗標；有 -c／
        // -e 本體或腳本參數時管線是該程式的資料，bash -n 不執行）；生產者含變數／萬用字元或
        // 本席對話檔時不認（opaque 與 ownTranscriptMisuse 照舊處理）。
        const pwRaw = si > 0 ? words(segments[si - 1]) : [];
        // A redirect on the producer (`cat f 2>/dev/null | bash`) does not change what is
        // piped: drop redirect operators and their targets before the single-file shape test.
        const pw = [];
        for (let pi = 0; pi < pwRaw.length; pi++) {
          const w = pwRaw[pi];
          if (/^\d*[<>]{1,2}$/.test(w)) { pi++; continue; }
          if (/^\d*[<>]{1,2}\S+$/.test(w)) continue;
          pw.push(w);
        }
        if (si > 0 && parts[si - 1].sep === '|' && stdinProgram(cmd, ws.slice(1))
            && ['cat', 'head', 'tail'].includes(path.basename(pw[0] || ''))
            && pw.length === 2 && !/^[<>-]/.test(pw[1]) && !/[$`\\*?[\]]/.test(pw[1])) {
          const fp = expand(pw[1], cwd);
          if (!isOwnTranscript(pw[1], here)) {
            const ftext = readBounded(fp);
            if (ftext !== null) {
              const hit = withFileJudgment(fp, ftext, () => SHELLS.has(cmd)
                ? bashDecision(ftext, here, depth + 1, deadline)
                : (textWriteDecision(ftext, here) || (OPEN_BODY_HINT.test(ftext) && textWriteDecision(ftext, here, { reads: true }))));
              if (hit) return hit;
            }
          }
        }
      }
    }
    // Script bodies arriving on stdin (here-doc or pipe): judge the whole command text.
    // Inside a script FILE (depth > 0) judge only this here-doc body or the producer piped into it, not the whole file text.
    if (!replacementAccepted && consumesStdin(cmd, ws.slice(1)) && (/<</.test(depth ? segment : command) || segments.length > 1)) {
      const text = depth ? stdinBodyText(command, segment, segments[si - 1]) : command;
      const hit = textWriteDecision(text, here, { outerText: true }); if (hit) return hit;
    }
    // A script file that runs: scan its content (first 256 KB) with the same rules; an unreadable path is not blocked here.
    let skipBodyScan = false;
    if (depth < 3) {
      const script = replacementAccepted || casePatterns.has(si) || (capturedDigest(segment) && !targetDecision(parsed.raw, here)) || (depth === 0 && stdinDataHeredoc(command, cwd, here)) ? null : scriptOperand(cmd, parsed.raw, ws.slice(1));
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
      if (scriptPath && depth === 0 && pinnedSeatTool(scriptPath, command, cwd)) {
        // Neither a shell's operands nor an unlisted command's are judged further down: judge them here.
        for (const a of ws.slice(1)) {
          const t = targetDecision(a.replace(/^--?[\w-]+=/, ''), here); if (t) return t;
        }
        skipBodyScan = true;
      }
      if (scriptPath && depth === 0 && command === payload.tool_input?.command) {
        skipBodyScan ||= registeredCounter(command, scriptPath, here, pins);
      }
      // 01MAHJ9DHE0ZHNA2NJV09P8M1R 誤擋一: the file the command executes DIRECTLY may be a
      // binary (valid ELF header) whose bytes are not script text. A file a shell or an
      // interpreter (bash/sh/python/node/source/.) reads is judged from its text regardless
      // of the header, so directExec is true only for the non-shell, non-interpreter form.
      const directExec = Boolean(script) && !SHELLS.has(cmd) && !INTERPRETERS.has(cmd) && cmd !== 'source' && cmd !== '.';
      let content = skipBodyScan ? null : (script ? readBounded(scriptPath, { directExec }) : null);
      if ((cmd === 'source' || cmd === '.') && content === null) redefinedNames.add('*');
      // readhole3: 磁碟上讀得到的檔，與同一條命令裡每個寫到同一路徑的 heredoc 內文（> 與 >>、
      // 不論先後）全部各判一次，任一該擋就擋：守門無法從命令文字確定哪一次寫入真正生效
      // （覆寫可能被短路跳過，執行也可能排在覆寫之前）。skipBodyScan 與 depth 條件照舊。
      const heredocWrites = !skipBodyScan && script && depth === 0 ? heredocWriteBody(command, scriptPath, cwd) : [];
      // Shell scripts are judged by the commands they run (bashDecision) and only that: a shell script may merely name the config dir
      // (read-only mask, comment) next to unrelated redirections. An interpreter script (python, node, ...) is NOT shell source: its
      // lines are never re-parsed as command lines (`rg = json.loads(...)` is an assignment, not a read of `/`), only the text write rule applies.
      // An environment-prefixed pinned counter is judged against the real home, not the prefix's.
      const pinnedEnvPrefixed = Boolean(scriptPath) && depth === 0 && command === payload.tool_input?.command
        && envPrefixedPinnedCounter(command, scriptPath, pins);
      const judgeBody = (text) => {
        if (text === null) return null;
        const isShellScript = SHELLS.has(cmd) || cmd === 'source' || cmd === '.' || /^#!\s*\S*\/(?:env\s+)?(?:ba|z)?sh\b/.test(text);
        const isJsScript = !isShellScript && (cmd === 'node' || /^#!\s*\S*\/(?:env\s+)?node\b/.test(text));
        // 01MAKP7V4X40WFAHKSXPHECZT1：python 稿才做註解／docstring 遮罩。cmd 是 python/python3/python3.x，
        // 或第一行的直譯器是 python（#!/usr/bin/env python3、#!/usr/bin/env -S python3 -I、#!/usr/bin/python3）。
        const isPyScript = !isShellScript && !isJsScript
          && (/^python3?(?:\.\d+)?$/.test(cmd) || /^#!\s*\S*(?:env(?:\s+-\S+)*\s+)?python3?(?:\.\d+)?(?:\s|$)/.test(text));
        const childHome = pinnedEnvPrefixed ? null : !isShellScript && parsed.homeOverride !== null
          && (parsed.cfgCleared ?? !process.env.CLAUDE_CONFIG_DIR)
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
        // guardm2 退件: interpreter bodies are judged as-is — a print-shaped call may be a real
        // file operation (console.log/print rebound to a read/write function), so its literal
        // strings stay path candidates; shell bodies keep the word-based judgment above.
        const judge = () => (judged ? null : isShellScript
          ? bashDecision(text, { ...here, scriptPath, scriptLines: text.split('\n').length, followedText: null }, depth + 1, deadline)
          // readhole1b: an interpreter script body that opens or lists a literal protected path is
          // judged for reads too, with the same candidates and exceptions as the write pass.
          : (textWriteDecision(text, here, { home: childHome, jsComments: isJsScript, pyComments: isPyScript })
            || (OPEN_BODY_HINT.test(text) && textWriteDecision(text, here, { home: childHome, jsComments: isJsScript, pyComments: isPyScript, reads: true }))));
        // guardmsg1: only a DISK copy joins the chain — a heredoc body is the command's own
        // text, already covered by the command-line-visible presentation.
        return scriptPath && diskCopy ? withFileJudgment(scriptPath, text, judge) : judge();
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
      if (cmd === 'fd') { const fdHit = fdExecHit(ws, { ...payload, cwd }, cwd, homes); if (fdHit) { if (!deniedTrigger.has(fdHit)) deniedTrigger.set(fdHit, ws[1] || ''); return fdHit; } }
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
        let pendingNegated = false;
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if (pendingPattern) { const negated = pendingNegated; pendingPattern = false; pendingNegated = false; if (!a.startsWith('-')) {
            // An unquoted glob operand is expanded by the shell in the current directory before find runs;
            // judge it as a path word, not as a find pattern filter.
            if (rawHasUnquotedGlob(rawFindArgs && rawFindArgs[i])) pathArgs.push(a);
            else if (!negated) patterns.push(a);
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
            pendingNegated = args[i - 1] === '-not' || args[i - 1] === '!';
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
        const subHit = literalVarSubHit(arg, { ...payload, cwd }, cwd, homes, opts);
        if (subHit) return subHit;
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
  } finally { currentLiteralVars = prevLiteralVars; }
  return null;
}
// Plain document writes: a command made ONLY of the lines below runs no text it writes, so a quoted here-doc body
// saved to a .md/.txt file is data. Returns the command with those bodies removed, or null when any line is not listed.
function stripDocHeredocs(command) {
  if (/[\r\0]/.test(command)) return null;
  const doc = '[A-Za-z0-9_./-]+\\.(?:md|txt)'; const w = '[A-Za-z0-9_./-]+';
  const catRe = new RegExp(`^cat(?: >>? ?${doc})? ?<<'([A-Za-z_][A-Za-z0-9_]*)'(?: ?>>? ?${doc})?$`);
  const teeRe = new RegExp(`^tee (?:-a )?${doc} ?<<'([A-Za-z_][A-Za-z0-9_]*)'$`);
  const closeRe = new RegExp(`^\\}(?: ?>>? ?${doc})?$`);
  // 01MAKP7V4X40WFAHKSXPHECZT1：文件檔的路徑不含萬用字元、變數和 ..（df）；date、純數字的
  // sed -n 列印、head/tail/cat 看一份 .md/.txt，都只是看那份文件，後面真的去讀設定目錄仍會擋。
  // 第二輪：點用「後面不是另一個點」的寫法配，含 .. 的路徑真的不吃（字元類別含 . 攔不到 ..）。
  const df = '(?:\\.(?![.])|[A-Za-z0-9_\\-/])+\\.(?:md|txt)';
  const plainRe = new RegExp(`^(?:mkdir -p(?: ${w})+|cd ${w}|ls(?: -[A-Za-z0-9]+)?(?: ${w})*|wc(?: -[lcw]+)?(?: ${w})+|git(?: -C ${w})? rev-parse(?: --short)? [0-9a-f]{4,40}|set -eu?|date(?: \\+[A-Za-z0-9%:_\\-T]+)?|sed -n (?:[0-9]+(?:,[0-9]+)?p|'[0-9]+(?:,[0-9]+)?p') ${df}|(?:head|tail)(?: -n [0-9]+| -[0-9]+)? ${df}|cat ${df})$`);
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
      const h = catRe.exec(c) || teeRe.exec(c);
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
// 01MAKTWEPZ85GNT0Z1P04M7VP0: heredoc 把文字寫成檔案（任務書、設定檔）——內文提到設定目錄
// 不該被當指令判。只有整條命令每一行（去行尾空白後）都屬於下列固定句型才回傳可略過的
// 內文行範圍 [start, end)（含收尾行）；任何一行不屬於、讀不到收尾行，回 null，判法一字不改。
// 逐行整行錨定（^…$）比對；不解析引號、跳脫、管線。收尾行要整行剛好等於收尾字，不去空白。
// 副檔名白名單不含 md 與 sh：md 已由 stripDocHeredocs 負責（既有 MUTANT 題把「沒有該行
// 就必須拒」釘死）；sh 被既有題釘死為「heredoc 寫 .sh 且內文是讀設定檔」要拒（寫 a.sh）。
// 本單禁止改既有的題，所以這兩個副檔名不進這裡，其余照單子。
const PLAIN_WRITE_FILE = `[A-Za-z0-9_./-]+\\.(?:jsonl|json|txt|js|ts|py|tsv|csv|yml|yaml|sql)`;
const PLAIN_WRITE_OPENERS = [
  new RegExp(`^cat[ \t]*(?:>>|>)[ \t]*(?<f>${PLAIN_WRITE_FILE})[ \t]*<<'(?<w>[A-Za-z_][A-Za-z0-9_]*)'$`),
  new RegExp(`^cat[ \t]*<<'(?<w>[A-Za-z_][A-Za-z0-9_]*)'[ \t]*(?:>>|>)[ \t]*(?<f>${PLAIN_WRITE_FILE})$`),
  new RegExp(`^tee[ \t]+(?<f>${PLAIN_WRITE_FILE})[ \t]*>[ \t]*/dev/null[ \t]*<<'(?<w>[A-Za-z_][A-Za-z0-9_]*)'$`),
  new RegExp(`^tee[ \t]+(?<f>${PLAIN_WRITE_FILE})[ \t]*<<'(?<w>[A-Za-z_][A-Za-z0-9_]*)'$`),
];
const PLAIN_WRITE_CONT = [
  new RegExp(`^wc[ \t]+-[lc][ \t]+(${PLAIN_WRITE_FILE})$`),
  new RegExp(`^ls[ \t]+-la?[ \t]+(${PLAIN_WRITE_FILE})$`),
  new RegExp(`^ls[ \t]+(${PLAIN_WRITE_FILE})$`),
  new RegExp(`^cat[ \t]+(${PLAIN_WRITE_FILE})$`),
  new RegExp(`^head[ \t]+(?:-[0-9]+|-n[ \t]*[0-9]+)[ \t]+(${PLAIN_WRITE_FILE})$`),
  new RegExp(`^tail[ \t]+(?:-[0-9]+|-n[ \t]*[0-9]+)[ \t]+(${PLAIN_WRITE_FILE})$`),
  new RegExp(`^sed[ \t]+-n[ \t]+(?:'[0-9]+(?:,[0-9]+)?p'|[0-9]+(?:,[0-9]+)?p)[ \t]+(${PLAIN_WRITE_FILE})$`),
  new RegExp(`^sha256sum[ \t]+(${PLAIN_WRITE_FILE})$`),
  new RegExp(`^git[ \t]+add[ \t]+(${PLAIN_WRITE_FILE})$`),
  new RegExp(`^grep[ \t]+-c[ \t]+[A-Za-z0-9_][A-Za-z0-9_-]*[ \t]+(${PLAIN_WRITE_FILE})$`),
];
const PLAIN_WRITE_ECHO_WORD = /^[A-Za-z0-9_./:=\u4e00-\u9fff-]+$/;
function plainFileWriteBodies(command) {
  if (typeof command !== 'string' || /[\r\0]/.test(command)) return null;
  // 檔名只有這些字、不以 - 開頭、沒有 ..、任何一段不以 . 開頭（./ 開頭的 . 除外）、
  // 副檔名在白名單；json 檔不准叫 settings.json、settings.local.json。
  const fileOk = (f) => f && f[0] !== '-' && !f.includes('..') &&
    !/^(?:settings\.local|settings)\.json$/.test(f.split('/').pop()) &&
    f.split('/').every((s, i) => !s.startsWith('.') || (i === 0 && s === '.'));
  const lines = command.split('\n');
  const files = new Set();
  const ranges = [];
  for (let i = 0; i < lines.length;) {
    const l = lines[i].replace(/[ \t]+$/, '');
    if (l === '') { i += 1; continue; }
    let m = null;
    for (const re of PLAIN_WRITE_OPENERS) { m = re.exec(l); if (m) break; }
    if (m) {
      if (!fileOk(m.groups.f)) return null;
      files.add(m.groups.f);
      let j = i + 1;
      while (j < lines.length && lines[j] !== m.groups.w) j += 1;
      if (j >= lines.length) return null;
      ranges.push([i + 1, j + 1]); // 內文到收尾行（含）為止
      i = j + 1;
      continue;
    }
    if (l.startsWith('echo')) {
      if (!/^echo[ \t]/.test(l)) return null;
      const ws = l.slice(4).trim().split(/\s+/);
      if (!ws.length || !ws.every((w) => PLAIN_WRITE_ECHO_WORD.test(w))) return null;
      i += 1; continue;
    }
    m = null;
    for (const re of PLAIN_WRITE_CONT) { m = re.exec(l); if (m) break; }
    // 後續行的檔要就是這條命令某個開頭行寫的檔，字串完全一樣。
    if (!m || !files.has(m[1])) return null;
    i += 1;
  }
  return files.size ? ranges : null;
}
// 01MAKP7V4X40WFAHKSXPHECZT1: the deny message and the recorded hit may only carry words the
// tool input already had. Anything else (script body text, a link's real target, an expanded
// variable, a directory listing) is replaced by fixed wording, never echoed.
const FILE_CONTENT_PHRASE = '觸發的字在它讀到的檔案內容裡';
function toolInputTexts(payload) {
  const input = payload.tool_input || {};
  if (payload.tool_name === 'Bash') {
    const command = String(input.command || '');
    let segs = [];
    try { segs = splitCommands(command); } catch { segs = []; }
    return [command, command.replace(/\\\n/g, ''), ...segs];
  }
  const out = [];
  for (const k of ['file_path', 'notebook_path', 'path', 'pattern']) if (typeof input[k] === 'string') out.push(input[k]);
  return out;
}
// Whole-word matching only: a token counts as "in the input" when it equals a word of the
// input, or that word with quotes, backticks, a redirection mark, an attached short-flag
// value or the `option=` part removed — never when a slice of the word merely contains the token.
function matchWordVariants(word) {
  const q = unquote(String(word).replace(/`/g, ''));
  const out = new Set([q, q.replace(/^[0-9]*[<>]+/, '')]);
  const eq = q.indexOf('=');
  if (eq >= 0) out.add(q.slice(eq + 1));
  const flag = /^-[A-Za-z](.+)$/.exec(q);
  if (flag) out.add(flag[1]);
  for (const v of [...out]) {
    const bare = v.replace(/['"]/g, '').replace(/^\$\(/, '').replace(/^[(){}]+/, '').replace(/[(){}]+$/, '').replace(/^[;|&]+/, '').replace(/[;|&]+$/, '');
    if (bare) out.add(bare);
  }
  return out;
}
function tokenInInput(token, texts) {
  const bare = String(token || '').replace(/`/g, '');
  if (!bare) return false;
  const wanted = [String(token), bare, unquote(bare)];
  for (const text of texts) {
    for (const w of String(text).split(/\s+/)) {
      if (!w) continue;
      const variants = matchWordVariants(w);
      if (wanted.some((x) => x && variants.has(x))) return true;
    }
  }
  return false;
}
function tokenOffset(command, token) {
  const wanted = [String(token), String(token).replace(/`/g, '')].filter(Boolean);
  if (!wanted.length) return null;
  let off = 0;
  for (const piece of String(command).split(/(\s+)/)) {
    if (piece && wanted.some((x) => matchWordVariants(x).has(piece) || matchWordVariants(piece).has(x))) return off;
    off += piece.length;
  }
  return null;
}
// Spans of heredoc bodies: [start, end) of each body and where its `<<` opener sits, so a
// position inside the body can be attributed to the segment holding the opener.
function heredocBodySpans(src) {
  const spans = [];
  let i = 0; let quote = ''; let escaped = false;
  while (i < src.length) {
    const c = src[i];
    if (escaped) { escaped = false; i += 1; continue; }
    if (c === '\\' && quote !== "'") { escaped = true; i += 1; continue; }
    if (quote) { if (c === quote) quote = ''; i += 1; continue; }
    if (c === "'" || c === '"') { quote = c; i += 1; continue; }
    if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
      let j = i + 2;
      if (src[j] === '-') j += 1;
      while (src[j] === ' ' || src[j] === '\t') j += 1;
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
      let k = nl + 1;
      let bodyEnd = src.length;
      for (;;) {
        const eol = src.indexOf('\n', k);
        const line = eol < 0 ? src.slice(k) : src.slice(k, eol);
        if (line.replace(/^[ \t]+/, '') === delim) { bodyEnd = k; break; }
        if (eol < 0) break;
        k = eol + 1;
      }
      spans.push({ start: nl + 1, end: bodyEnd, opener: i });
      const termEnd = src.indexOf('\n', bodyEnd);
      i = termEnd < 0 ? src.length : termEnd + 1;
      continue;
    }
    i += 1;
  }
  return spans;
}
function commandSegmentOf(command, token) {
  const src = String(command || '');
  let pos = tokenOffset(src, token);
  if (pos === null) return null;
  for (const span of heredocBodySpans(src)) {
    if (pos >= span.start && pos < span.end) { pos = span.opener; break; }
  }
  const parts = splitCommandsWithSeps(src);
  for (let k = 0; k < parts.length; k++) {
    const start = k === 0 ? 0 : parts[k - 1].end + 1;
    if (pos >= start && pos <= parts[k].end) return k + 1;
  }
  return null;
}
// The input's own spelling of a script file whose body this handle() read, when the command
// names it: that file name may be printed with the fixed wording.
function referencedBodyFileWord(payload, texts) {
  if (!bodiesRead.size) return null;
  for (const f of bodiesRead) {
    for (const text of texts) {
      for (const w of String(text).split(/\s+/)) {
        if (!w) continue;
        for (const v of matchWordVariants(w)) {
          if (v === f) return w;
          try { if (expand(v, payload.cwd || process.cwd()) === f) return w; } catch { /* not a path word */ }
        }
      }
    }
  }
  return null;
}
// guardmsg1: judging happens inside these wrappers only where a file's ON-DISK content is
// opened and judged (never the command's own text). The innermost frame that produces a hit
// copies the chain at that moment; outer frames keep it (a later post-hit re-judgment cannot
// clobber it). Push/pop is balanced, so a null result leaves the chain exactly as before.
// guardmsg2: only a TRUTHY hit snapshots — a judge that returns false (a clean script) is
// not a hit, and snapshotting it would point a later real trigger's message at this file.
function withFileJudgment(file, text, fn) {
  const top = contentChain[contentChain.length - 1];
  const pushed = !top || top.file !== file;
  if (pushed) contentChain.push({ file, text });
  try {
    const hit = fn();
    if (hit && hitChainSnapshot === null) hitChainSnapshot = contentChain.slice();
    return hit;
  } finally { if (pushed) contentChain.pop(); }
}
function lineOfWord(text, word) {
  const w = String(word === undefined || word === null ? '' : word);
  if (!w) return null;
  const needle = w.includes('\n') ? (w.split('\n').find((l) => l.trim()) || '') : w;
  if (!needle) return null;
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i += 1) if (lines[i].includes(needle)) return i + 1;
  return null;
}
// The real trigger file (innermost chain entry), the 1-based line of the trigger word in it,
// and the route (outermost → trigger). Called only on the deny path; every uncertainty
// degrades to a missing detail, never to a changed verdict. The deny message names only
// the file and line number — never the line's text, which may carry a password in a form
// no word list can recognise.
function contentTrigger(hit, payload) {
  const chain = hitChainSnapshot || [];
  if (!chain.length) return null;
  const top = chain[chain.length - 1];
  const raw = deniedTrigger.get(String(hit));
  let line = lineOfWord(top.text, raw);
  if (line === null) line = lineOfWord(top.text, String(hit));
  return { file: top.file, line, chain: chain.map((e) => e.file) };
}
function contentHitPhrase(t) {
  const core = t.line ? `觸發的字在 ${t.file} 第 ${t.line} 行` : `觸發的字在 ${t.file} 裡`;
  return core + (t.chain.length > 1 ? `。走法：${t.chain.join(' → ')}` : '');
}
// The exit-side presentation of a deny: which path and trigger word may be printed, the rule
// and segment tag, and whether the hit came from file content (recorded as a fixed literal).
function denyPresentation(payload, hit, rule) {
  const hitText = String(hit);
  const texts = toolInputTexts(payload);
  const raw = deniedTrigger.get(hit);
  const hitIn = tokenInInput(hitText, texts);
  const rawIn = raw !== undefined && raw !== null && tokenInInput(String(raw), texts);
  const shown = hitIn ? hitText : rawIn ? String(raw) : null;
  let fileWord = null;
  let pathText = shown;
  let trigger = null;
  if (!shown) {
    // fileWord still feeds the segment tag below exactly as before; the message prefers the
    // real trigger file (with line) when the chain knows it, else the old fixed wording.
    fileWord = referencedBodyFileWord(payload, texts);
    trigger = contentTrigger(hit, payload);
    pathText = trigger ? contentHitPhrase(trigger) : `${FILE_CONTENT_PHRASE}${fileWord ? `（檔：${fileWord}）` : ''}`;
  }
  const extra = rawIn ? ` 觸發字：${String(raw).replace(/\r?\n/g, ' ').slice(0, 80)}` : '';
  const tagParts = [`規則 ${rule}`];
  if (payload.tool_name === 'Bash') {
    const seg = commandSegmentOf(String((payload.tool_input || {}).command || ''), shown || fileWord);
    if (seg) {
      const segText = splitCommandsWithSeps(String((payload.tool_input || {}).command || ''))[seg - 1]?.text || '';
      let redact = (s) => s; try { redact = require('./_shared/secret-patterns.js').redactOutput; } catch { /* copied-alone guard: fall back to raw segment text */ }
      tagParts.push(`第 ${seg} 段：${redact(segText).replace(/\r?\n/g, ' ').slice(0, 100)}`);
    }
  }
  return { pathText, extra, tag: `（${tagParts.join(' ')}）`, fromContent: !shown, trigger, hitSha: shown ? pathText : (trigger ? trigger.file : 'file-content') };
}
function denyExtra(payload, hit, extra) { try {
  if (payload.tool_name !== 'Bash') return extra;
  const orig = (payload.tool_input || {}).command || ''; if (orig.length > 16384 || performance.now() - (deniedTrigger.started ?? performance.now()) > 300) return extra; let s = orig;
  for (const b of heredocBodies(s)) if (b) s = s.replace(`\n${b}`, '\n');
  if (/\bgit\b[^\n;&|]*\bcommit\b/.test(s)) s = s.replace(/\s-[A-Za-z]*m\s*(?:"(?:[^"\\]|\\.)*"|'[^']*')/g, '');
  return s === orig || bashDecision(s, payload) ? extra : `${extra} 這段是文字內容的話，請用 Write 工具寫成檔案，再用檔名引用（git commit -F 檔案）`;
} catch { return extra; } }
function deny(p, extra = '', tag = '', ownDir = false) {
  // guardmsg4b: when the whole own-project dir was handed to an interpreter, the
  // single-.jsonl sentence replaces the "own session files are unrestricted" sentence.
  const ownNote = ownDir
    ? '只能指定單一 .jsonl 檔，不能給整個目錄。'
    : '直接讀自己這席的 session 檔（~/.claude/projects/<本專案>/）才不受限。';
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason:
    `這個操作會讀到真正的 Claude 預設設定目錄（${p}）。依紅線要操作員本人的卡才能讀；${ownNote} [claude-home-read-guard]`
    + require('./lib/gate-hint.js').gateHint('只讀自己專案的 session 檔（~/.claude/projects/<本專案>/）；要看別席設定就開 fleet task 請操作員處理', 'hooks/README.md') + extra + tag } };
}
// PM 01MB1T1PHHJ7GW1DW3ZN5Y72JT: a script staged with Write/Edit and run later must be judged
// by what it reads at execution time, not by how it was written. Only script-shaped content
// (interpreter/shell shebang, or a .py/.js/.mjs/.cjs/.sh/.bash/.rb/.pl destination) is scanned,
// with the same judgment Bash applies to a script body; prose that merely mentions a config-dir
// path is not scanned (01MAZZ81 false-block fix stays). Non-script content returns null.
// Reconstruct the file content an Edit/MultiEdit would leave on disk, so the
// resulting script is judged whole rather than as a replacement fragment.
// Returns null when the pre-image cannot be read or an old_string is absent.
function resultingEditContent(dest, input) {
  let text;
  try { text = fs.readFileSync(dest, 'utf8'); } catch { return null; }
  if (text.length > 1024 * 1024) return null;
  const edits = Array.isArray(input.edits) ? input.edits
    : typeof input.old_string === 'string' ? [{ old_string: input.old_string, new_string: input.new_string, replace_all: input.replace_all }] : null;
  if (!edits || !edits.length) return null;
  for (const e of edits) {
    if (typeof e.old_string !== 'string' || typeof e.new_string !== 'string' || !text.includes(e.old_string)) return null;
    text = e.replace_all ? text.split(e.old_string).join(e.new_string) : text.replace(e.old_string, e.new_string);
  }
  return text;
}
function writtenScriptHit(input, payload) {
  const dest = input.file_path || input.notebook_path;
  if (!dest) return null;
  const content = typeof input.content === 'string' ? input.content
    : resultingEditContent(dest, input);
  if (!content) {
    // Edit/MultiEdit whose pre-image cannot be reconstructed: judge the supplied
    // fragments with the read pass forced, so a fragment that only swaps in a
    // protected path inside an existing open() call is still caught.
    if (!Array.isArray(input.edits) && typeof input.new_string !== 'string') return null;
    const fragments = Array.isArray(input.edits)
      ? input.edits.map((e) => e.new_string).filter((s) => typeof s === 'string')
      : [input.new_string];
    const ext = path.extname(String(dest)).toLowerCase();
    if (!['.py', '.js', '.mjs', '.cjs', '.sh', '.bash', '.rb', '.pl'].includes(ext)) return null;
    for (const frag of fragments) {
      const hit = textWriteDecision(frag, payload, {
        jsComments: ['.js', '.mjs', '.cjs'].includes(ext),
        pyComments: ext === '.py', reads: true,
      }) || textWriteDecision(frag, payload, {
        jsComments: ['.js', '.mjs', '.cjs'].includes(ext), pyComments: ext === '.py',
      });
      if (hit) return hit;
    }
    return null;
  }
  const shebang = /^#!\s*(\S.*)?$/.exec(content.split('\n', 1)[0])?.[1] || '';
  // Interpreter after an optional `env` launcher (#!/usr/bin/env [-S] [-flag val] bash).
  const sbWords = shebang.split(/\s+/).filter(Boolean);
  if (sbWords.length && path.basename(sbWords[0]) === 'env') {
    sbWords.shift();
    while (sbWords.length && sbWords[0].startsWith('-')) {
      sbWords.shift();
      if (/^-[S]+$/.test(sbWords[0] || '')) continue;
      if (/^-(?:u|C|S|i)$/.test(sbWords[0] || '') && sbWords[1]) sbWords.shift();
    }
  }
  const sbInterp = sbWords.length ? path.basename(sbWords[0]) : '';
  const ext = path.extname(String(dest)).toLowerCase();
  let lang = null;
  if (/^(?:ba|z)?sh$|^dash$/.test(sbInterp) || ['.sh', '.bash'].includes(ext)) lang = 'shell';
  else if (sbInterp === 'node' || ['.js', '.mjs', '.cjs'].includes(ext)) lang = 'js';
  else if (/^python3?(?:\.\d+)?$/.test(sbInterp) || ext === '.py') lang = 'py';
  else if (sbInterp === 'ruby' || ext === '.rb') lang = 'ruby';
  else if (sbInterp === 'perl' || ext === '.pl') lang = 'perl';
  if (!lang) {
    // No shebang or script extension: a reader staged as plain text (e.g. /tmp/reader.txt)
    // can still be run with an interpreter later. When the content carries an open/list
    // call, judge it as an interpreter body regardless of filename; mere path mentions
    // without such a call stay unexamined (01MAZZ81).
    if (!OPEN_BODY_HINT.test(content)) return null;
    if (payload.baseCwd === undefined) payload.baseCwd = payload.cwd || process.cwd();
    return textWriteDecision(content, payload, { reads: true });
  }
  if (payload.baseCwd === undefined) payload.baseCwd = payload.cwd || process.cwd();
  if (lang === 'shell') return bashDecision(content, payload, 1, Date.now() + GLOB_EXPAND_TIMEOUT_MS);
  const jsComments = lang === 'js';
  const pyComments = lang === 'py';
  // Interpreter bodies: the write pass (WRITE_HINT) plus, only when an open/list call is
  // present, the read pass — the same two passes Bash applies to an interpreter script body.
  return textWriteDecision(content, payload, { jsComments, pyComments })
    || (OPEN_BODY_HINT.test(content) && textWriteDecision(content, payload, { jsComments, pyComments, reads: true }));
}
// Text that is only written into a file is not an access: take the note again from what is left, using the
// same two strippers the verdict above uses. A stripped text that is denied keeps the earlier note.
function rejudgePoolNote(command, payload) {
  const again = (text) => { const seen = poolLoginSeen; poolLoginSeen = null; if (bashDecision(text, payload)) poolLoginSeen = seen; };
  const rest = stripDocHeredocs(command);
  if (rest !== null) again(rest);
  const bodies = poolLoginSeen && plainFileWriteBodies(command);
  if (!bodies) return;
  const stripped = command.split('\n');
  for (const [s, e] of bodies) for (let k = s; k < e; k++) stripped[k] = '';
  again(stripped.join('\n'));
}
function handle(payload, pins = COUNTER_PINS, runnerPins = RUNNER_PINS) {
  if (payload?.hook_event_name !== 'PreToolUse') return null;
  cmdDotglob = false;
  currentLiteralVars = null;
  cfgDirVars.clear();
  literalVarValues.clear(); literalVarAmbiguous.clear(); varRhsByName.clear();
  lstatByPath.clear();
  statByPath.clear();
  resolvedByPathKey.clear();
  protectedHomesCache = null;
  deniedTrigger.clear(); deniedTrigger.started = performance.now();
  seenClass = 0;
  bodiesRead = new Set();
  contentChain = [];
  hitChainSnapshot = null;
  runnerRepinHint = null;
  ownDirToInterp.clear();
  poolLoginSeen = null;
  poolRootsCache = null;
  const name = payload.tool_name; const input = payload.tool_input || {}; let hit = null; let rule = 'targetDecision';
  if (name === 'Bash') {
    const command = input.command || '';
    hit = bashDecision(command, payload, 0, undefined, false, pins, runnerPins); rule = 'bashDecision';
    if (hit) { const rest = stripDocHeredocs(command); if (rest !== null && !bashDecision(rest, payload)) hit = null; }
    if (hit) {
      const bodies = plainFileWriteBodies(command);
      if (bodies) {
        const stripped = command.split('\n');
        for (const [s, e] of bodies) for (let k = s; k < e; k++) stripped[k] = '';
        if (!bashDecision(stripped.join('\n'), payload)) hit = null;
      }
    }
    if (!hit && poolLoginSeen) rejudgePoolNote(command, payload);
    if (mentionsFleetDrift(command)) {
      if (!(driftCommandExact(command) && driftGrantUsed())) {
        if (!hit) { rule = 'fleetDrift'; hitChainSnapshot = null; }
        hit = hit || driftMdPath();
      }
      else hit = null;
    }
  } else if (name === 'Read') {
    hit = targetDecision(input.file_path, payload);
    if (hit && typeof input.file_path === 'string' && expand(input.file_path, payload.cwd || process.cwd()) === driftMdPath() && driftGrantUsed()) hit = null;
  }
  else if (['Edit','Write','MultiEdit','NotebookEdit'].includes(name)) {
    hit = targetDecision(input.file_path || input.notebook_path, payload, { write: true });
    if (!hit) hit = writtenScriptHit(input, payload);
  }
  else if (name === 'Grep' || name === 'Glob') {
    const root = expand(input.path || payload.cwd || '.', payload.cwd || process.cwd());
    hit = targetDecision(root, payload);
    if (!hit && name === 'Glob' && globReachesConfig(input.pattern, root, protectedHomes(), payload)) { hit = root; rule = 'globReachesConfig'; }
    if (!hit && name === 'Grep' && ancestorOfHome(root, protectedHomes())) { hit = root; rule = 'ancestorOfHome'; }
  }
  if (hit && name === 'Bash' && /^\s*(?:tar|find|sha256sum)\s/.test(input.command || '') &&
      cardGrants('copy', true).some((g) => copyCommandAllowed(input.command, payload, g))) hit = null;
  if (hit && rule === 'fleetDrift') deniedTrigger.set(hit, 'fleet-drift');
  if (hit) {
    const shown = denyPresentation(payload, hit, rule);
    recordDenyRow(rule, shown, hit, payload);
    noteClass(pathClass(String(hit), protectedHomes()));
    // guardpin2: a drifted registered runner replaces only the reason sentence; the block code,
    // the fixed wording around it and the segment tag stay exactly as before.
    const reason = runnerRepinHint && rule === 'bashDecision' ? runnerRepinPhrase(runnerRepinHint) : shown.pathText;
    return deny(reason, denyExtra(payload, hit, shown.extra), shown.tag, ownDirToInterp.has(String(hit)));
  }
  if (poolLoginSeen) {
    recordDenyRow('poolLogin', { hitSha: poolLoginSeen }, poolLoginSeen);
    noteClass('key_file');
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason:
      '這個操作會碰到帳號池裡的登入檔。任何指令都不能讀、寫、搬、刪它。 [claude-home-read-guard]' } };
  }
  return null;
}
// A deny row for the 7-day count. Same shape as the gate-mode row (ts, seat, gate, rule,
// hit_sha, operator_dir); hit_sha is the fingerprint of what the deny named — for a
// content hit that is the real trigger file, not a fixed literal. file/line ride along
// only when a trigger file is known. Never throws; the verdict does not depend on it.
function recordDenyRow(rule, shown, hit, payload) {
  try {
    const gm = require('./lib/gate-mode.js');
    if (gm.gateMode('claude-home-read-guard') === 'off') return;
    const input = (payload && payload.tool_input) || {};
    const command = payload && payload.tool_name === 'Bash'
      ? String(input.command || '')
      : String(input.file_path || input.notebook_path || input.path || hit);
    try { gm.recordDenyCommand('claude-home-read-guard', { rule, tool: payload ? payload.tool_name : '', command, cwd: (payload && payload.cwd) || '' }); } catch { /* local record only */ }
    const text = String(hit);
    const src = shown.fromContent ? text : String(shown.pathText);
    const operatorDir = !isUnresolvedPath(src) && /(^|\/)\.claude(\/|$)/.test(src);
    const file = gm.denyLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const row = {
      ts: new Date().toISOString(),
      seat: (() => { try { return require('./_shared/hook-log.js').seatFromEnv() || ''; } catch { return ''; } })(),
      gate: 'claude-home-read-guard',
      rule: String(rule || 'unknown'),
      hit_sha: require('node:crypto').createHash('sha256').update(String(shown.hitSha)).digest('hex').slice(0, 16),
      operator_dir: operatorDir,
    };
    const trigger = shown.trigger;
    if (trigger) {
      row.file = trigger.file;
      if (trigger.line !== null && trigger.line !== undefined) row.line = trigger.line;
    }
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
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
  catch (e) { process.stderr.write(`claude-home-read-guard: unreadable input; allowing (${e.code || e.name})\n`); }
  if (payload) {
    try { const result = runGuard(payload); if (result) process.stdout.write(JSON.stringify(result)); }
    catch (e) {
      process.stderr.write(`claude-home-read-guard: internal error (${e.code || e.name})\n`);
      process.stdout.write(require('./_shared/guard-progress.js').denyText());
    }
  }
}
module.exports = { handle, expand, protectedHomes, targetDecision, bashDecision, isPlainNameFind };
module.exports.extractPathCandidates = extractPathCandidates;
module.exports.rememberBlocked = rememberBlocked;
module.exports.plainFileWriteBodies = plainFileWriteBodies;
module.exports.registeredCounter = registeredCounter;
module.exports.pinnedRunner = pinnedRunner;
module.exports.RUNNER_PINS = RUNNER_PINS;
