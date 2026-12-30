'use strict';

// scripts/lib/bash-launch-rules.js — the ONE definition of the Bash-launch hazards that
// hooks/depth0-delegate-gate.js checks on every Bash call (all depths, BL-0019):
//   3. zsh-expansion (WARN, zsh only, never a deny) — a word starting with `=<char>` (zsh EQUALS
//      expansion) or an unquoted glob that matches nothing (zsh `nomatch` aborts the whole line).
//      Prefers silence: `**`, a partly-quoted word, a directory that cannot be read within the 50 ms budget,
//      or oversized input ⇒ no warning.
//   8. secret-print (BLOCK by default; knob block|warn|off) — commands that dump secret values; use safe-inspect.js.
//  10. zsh-only-syntax (DENY by default; knob off|warn|deny) — zsh parameter flags `${(...)}`, glob qualifiers such as
//      `*(.)`, and `=(...)` temp-file process substitution outside quoted text: Claude Code cannot parse them and
//      would hold the call on a permission prompt that auto-denies. Single-quoted spans, double-quoted data (but NOT
//      `${(...)}` flags, which zsh still expands inside double quotes), comments, and heredoc bodies are ignored.
// Rules run on EXECUTABLE text (heredoc bodies / comments stripped by bash-wait-rules.js).
// Recursive deletes are judged in recursive-rm-rules.js, which reuses findSubstitutions() and commandPosition() from here.
//
// scripts/lib/dispatch-detach.sh is NOT a launcher: it is a sourceable helper the read rails
// source to detach THEMSELVES (setsid supervisor + durable result file). Nothing to allow here.

const fs = require('fs');
const os = require('os');

const path = require('path');
const { executableText } = require('./bash-wait-rules.js');


// Rail entrypoints that LAUNCH a worker (an explicit list: dispatch-status.js / dispatch-contract.js /
// dispatch-tree.js are observers and validators, not launchers). Never a *.test.* file.
const RAIL_NAMES = 'hetero|review|author|author-kimi|consult|discuss|explore|foreman|batch|anthropic-review|local-openai|plan-review|experience-critic|panel|from-scratch|research|vision-review|board-publish|closeout-table|gate-stats|precheck|readback|refill|ticket';
// Any path (or none) in front of a listed rail file name counts: `cd scripts && bash dispatch-review.sh &`.
const RAIL_PATH_RE = new RegExp(`(?:^|/)dispatch-(?:${RAIL_NAMES})\\.(?:sh|js)$`);
const PREFIX_CMDS = new Set(['time', 'exec', 'command', 'sudo', 'nice', 'nohup', 'setsid', 'env', 'bash', 'sh', 'zsh', 'dash', 'node', 'stdbuf', 'timeout',
  'ionice', 'flock', 'chrt', 'taskset', 'xargs', 'parallel']);
// Leading positional words a prefix command consumes before the real command: `flock FILE cmd`, `chrt PRIO cmd`,
// `taskset MASK cmd` (`taskset -c LIST cmd` has no mask word: handled where the flags are read).
const POSITIONAL = { flock: 1, chrt: 1, taskset: 1 };
// Flags of a prefix command that consume the NEXT word as their value.
const VALUE_FLAGS = {
  nice: new Set(['-n']), sudo: new Set(['-u', '-g', '-h', '-p', '-C']), env: new Set(['-u', '-C', '-S']), timeout: new Set(['-s', '-k']),
  ionice: new Set(['-c', '-n', '-p', '-P', '-u']), flock: new Set(['-w', '-E', '--timeout', '--conflict-exit-code']),
  taskset: new Set(['-c', '--cpu-list']), xargs: new Set(['-P', '-n', '-L', '-I', '-d', '-E', '-s', '-a', '-R', '-S']),
  // GNU parallel: `parallel [options] command {} ::: args` (options per its man page)
  parallel: new Set(['-j', '--jobs', '-n', '--max-args', '-N', '-S', '--sshlogin', '-a', '--arg-file', '-I', '-d', '--delimiter', '-L', '--max-lines',
    '--joblog', '--results', '--delay', '--timeout', '--retries', '--workdir', '--tagstring', '--colsep', '-C']),
};
// Shell keywords that precede a command: `for …; do CMD &`, `if …; then CMD`, `{ CMD; }`.
const KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '{', '!', '(']);

const CLOSERS = [
  { close: /^\}(?:\s|$)/, open: /^\{(?:\s|$)/ },
  { close: /^done(?:\s|$)/, open: /^(?:for|while|until|select)\s/ },
  { close: /^fi(?:\s|$)/, open: /^if\s/ },
  { close: /^esac(?:\s|$)/, open: /^case\s/ },
];

// Cost bounds: the closer pull-back below scans backwards (quadratic over `} & } & …`), and `$(…)` scans
// run per segment. Past SEG_MAX_TEXT the structural passes are skipped (plain `&`/list marking only);
// within it the pull-back looks at most CLOSER_SCAN_MAX segments back.
const SEG_MAX_TEXT = 16384;
const CLOSER_SCAN_MAX = 64;

// Split into segments with their terminator. Quote-aware; `&&`, `||`, `|`, `;`, newline end a
// segment; a single `&` (not `>&`, `&>`, `&&`) ends a segment AND marks it backgrounded.
function segments(text) {
  const out = [];
  let cur = '';
  let curBlank = true; // amortised stand-in for cur.trim() === ''
  const add = (extra) => { if (curBlank && extra.trim()) curBlank = false; cur += extra; };
  let q = null;
  const s = String(text);
  // `listStart`: index of the first segment of the current `;`/newline-delimited list. A single `&`
  // backgrounds the WHOLE list (`a && b | c &`), so every segment since listStart is marked.
  let listStart = 0;
  const big = s.length > SEG_MAX_TEXT;
  let pipeNext = false; // the next segment is the right-hand side of a `|` / `|&`
  let condNext = false; // the next segment follows `&&` / `||`: it runs only conditionally
  let orNext = false; // a `||` was seen earlier in this list (sticky to the list end): a `cd` before it may not have taken effect
  let listN = 0; // index of the `;`/newline/`&`-delimited list the next segment belongs to
  let subDepth = 0; // inside a `( … )` subshell: its background jobs are NOT waitable by the outer shell
  // `lvl`: which shell a segment runs in. A `wait` only sees jobs of its OWN shell level (the script itself, or one
  // `( … )` subshell of it); expandSegments prefixes the script id so `bash -c` / `$( )` bodies are levels of their own.
  const lvlStack = [0];
  let lvlN = 0;
  let inner = 0; // unquoted `(` that is not a subshell opener (`$(`, `f(`)
  let bt = false; // inside an unquoted backtick substitution
  const push = (bg, endsList = false, end = s.length) => {
    if (cur.trim()) { out.push({ text: cur.trim(), start: end - cur.length + (cur.length - cur.trimStart().length), bg, sub: subDepth > 0, pipe: pipeNext, cond: condNext, or: orNext, list: listN, lvl: lvlStack[lvlStack.length - 1], plvl: lvlStack.length > 1 ? lvlStack[lvlStack.length - 2] : null }); pipeNext = false; condNext = false; }
    cur = '';
    curBlank = true;
    if (bg) {
      for (let k = listStart; k < out.length; k += 1) out[k].bg = true;
      // `{ a; } &`, `for …; do …; done &`, `if …; then …; fi &` — a closer segment pulls back to its
      // matching opener (nesting counted), and everything in between is backgrounded too.
      const last = out[out.length - 1];
      const closer = !big && last && CLOSERS.find((c) => c.close.test(last.text));
      if (closer) {
        let depthN = 0;
        for (let k = out.length - 1; k >= 0 && k >= out.length - CLOSER_SCAN_MAX; k -= 1) {
          const t = out[k].text.replace(/^(?:do|then|else)\s+/, "");
          if (closer.close.test(t)) depthN += 1;
          else if (closer.open.test(t)) depthN -= 1;
          if (depthN === 0) { for (let j = k; j < out.length; j += 1) out[j].bg = true; break; }
        }
      }
    }
    if (endsList) { listStart = out.length; listN += 1; condNext = false; orNext = false; }
  };
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (q) {
      if (c === '\\' && q === '"' && i + 1 < s.length) { add(c + s[i + 1]); i += 1; continue; }
      if (c === q) q = null;
      add(c); continue;
    }
    if (c === '\\' && i + 1 < s.length) { add(c + s[i + 1]); i += 1; continue; }
    if (c === "'" || c === '"') { q = c; add(c); continue; }
    if (c === '`') { bt = !bt; add(c); continue; }
    if (c === '(' && curBlank) { subDepth += 1; lvlN += 1; lvlStack.push(lvlN); continue; } // leading subshell paren
    if (c === '(') { inner += 1; add(c); continue; }
    if (c === ')') {
      if (inner > 0) inner -= 1;
      else if (subDepth > 0) { push(false, false, i); subDepth -= 1; lvlStack.pop(); continue; } // closes a subshell
      add(c); continue;
    }
    // Inside an unquoted `$( … )` or backtick pair the separators belong to that substitution: keep it one segment (it is
    // re-parsed on its own by expandSegments), otherwise `echo $(rail &)` would be torn apart.
    if ((inner > 0 || bt) && (c === '\n' || c === ';' || c === '|' || c === '&')) { add(c); continue; }
    if (c === '\n' || c === ';') { push(false, true, i); continue; }
    if (c === '|' && s[i - 1] === '>') { add(c); continue; } // `>|` clobber redirect, not a pipe
    if (c === '|') {
      push(false, false, i);
      if (s[i + 1] === '|') { i += 1; condNext = true; orNext = true; continue; } // `||`
      if (s[i + 1] === '&') { i += 1; if (out.length) out[out.length - 1].pipeErr = true; } // `|&` pipes stderr too
      if (out.length) out[out.length - 1].pipe = true; // a pipeline member: `wait | cat` waits for nothing
      pipeNext = true; continue;
    }
    if (c === '&') {
      if (s[i + 1] === '&') { push(false, false, i); i += 1; condNext = true; continue; }
      if (s[i - 1] === '>' || s[i + 1] === '>') { add(c); continue; } // `2>&1`, `&>file`
      push(true, true, i); continue;
    }
    add(c);
  }
  push(false, true);
  return out;
}

// Quoted spans become a same-length run of `x` (NOT blanks): a word like `"a"=b` stays one word and
// its quoted part can never look like `=`/glob syntax.
function maskQuotes(seg) {
  return seg.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, (m) => 'x'.repeat(m.length));
}

// Tokens of a segment: { raw, masked } pairs (masking preserves length, so offsets line up).
function tokens(segText) {
  const masked = maskQuotes(segText);
  const out = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(masked)) !== null) out.push({ raw: segText.slice(m.index, m.index + m[0].length), masked: m[0], start: m.index });
  return out;
}

// Interpreter one-liners whose string argument is run by a shell (python / perl / ruby / node).
const INTERP_C_RE = /^(?:\S*\/)?(?:python[0-9.]*|perl|ruby|node)\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*[ce]\s+(?:'([^']*)'|"((?:\\.|[^"\\])*)")/;
const SHELL_CALL_RE = /(os\.(?:system|popen)|subprocess\.(?:run|call|Popen|check_call|check_output|getoutput)|child_process\.(?:exec|execSync|spawn)|\bsystem)\(\s*(?:'([^']*)'|"((?:\\.|[^"\\])*)")/g;
// List-form launches: python `subprocess.Popen(['rail', ...])`, node `spawn('rail', [args])` / `spawn('bash', ['rail', ...])`.
const LIST_CALL_RE = /(subprocess\.Popen|child_process\.(?:spawn|execFile)|\b(?:spawn|execFile))\(\s*(\[[^\]]*\]|'[^']*'|"[^"]*")(?:\s*,\s*(\[[^\]]*\]))?/g;
// Does the child launched by the call at `body[idx]` outlive the one-liner? One judgment for the list AND the
// string (`shell=True` / `{shell: true}`) forms (BL-0190). Python's Popen child outlives the interpreter unless
// THIS launch is waited on; a node child keeps the event loop alive (the call blocks) unless THIS launch is
// unref'd (`detached` alone is not enough). "This launch" = a `.wait()` / `.communicate()` / `.unref()` chained
// on the call, or one on the variable the call is assigned to (`p = Popen(...)` … `p.wait()`); a wait or unref on
// any other variable says nothing about this child. `with Popen(...) as p:` waits on exit.
const CHILD_ASSIGN_RE = /([\w$]+(?:\s*\.\s*[\w$]+)*)\s*=(?!=)\s*(?:[\w$]+(?:\(\s*['"][\w:./-]*['"]\s*\))?\s*\.\s*)*$/;
function callCloseIndex(body, open) { // index just past the `)` matching body[open] === '(' (quote-aware), or -1
  let depth = 0;
  for (let i = open; i < body.length; i++) {
    const c = body[i];
    if (c === '"' || c === "'") { // skip a quoted string
      for (i += 1; i < body.length && body[i] !== c; i++) if (body[i] === '\\') i += 1;
    } else if (c === '(') depth += 1;
    else if (c === ')' && (depth -= 1) === 0) return i + 1;
  }
  return -1;
}
function childOutlivesCall(call, body, idx) {
  const py = /Popen/.test(call);
  const verbs = py ? 'wait|communicate' : 'unref';
  const before = body.slice(0, idx);
  if (py && /\bwith\s+$/.test(before)) return false;
  const open = body.indexOf('(', idx);
  const close = open < 0 ? -1 : callCloseIndex(body, open);
  if (close >= 0 && new RegExp(`^\\s*\\.\\s*(?:${verbs})\\s*\\(`).test(body.slice(close))) return !py; // chained on the call
  const vm = CHILD_ASSIGN_RE.exec(before);
  // Only the text after THIS call counts, up to the next re-assignment of the same handle (BL-0192): a later
  // `p = Popen(B)` replaces the handle, so a `p.wait()` after it belongs to B, not to this launch.
  const name = vm ? vm[1].replace(/\s+/g, '').replace(/[$.]/g, '\\$&') : '';
  let after = close >= 0 ? body.slice(close) : '';
  const re = vm ? name.replace(/\\\./g, '\\s*\\.\\s*') : '';
  const rebind = vm ? new RegExp(`(?<![\\w$.])${re}\\s*=(?!=)`).exec(after) : null;
  if (rebind) after = after.slice(0, rebind.index);
  const waited = !!vm && new RegExp(`(?<![\\w$.])${re}\\s*\\.\\s*(?:${verbs})\\s*\\(`).test(after);
  return py ? !waited : waited;
}
const LIST_WORD_RE = /'([^']*)'|"([^"]*)"/g;
const listWords = (txt) => { const o = []; let m; LIST_WORD_RE.lastIndex = 0; while ((m = LIST_WORD_RE.exec(txt)) !== null) o.push(m[1] !== undefined ? m[1] : m[2]); return o; };
const SHELL_C_RE = /^(?:\S*\/)?(?:bash|sh|zsh|dash)\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*c\s+(?:'([^']*)'|"((?:\\.|[^"\\])*)")/;

// ---- `$(…)` / backtick scanner -------------------------------------------------------------------
// Paren-DEPTH scan (a regex cannot nest): quotes, backticks, `#` comments and heredoc bodies inside
// the substitution are skipped, so a `(` or `)` in a commit-message heredoc never ends the span.
function skipDq(s, i) { // i is just past an opening `"`; returns the index just past the closing one
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '"') return i + 1;
    if (c === '$' && s[i + 1] === '(') { const e = closeParen(s, i + 2); if (e < 0) return s.length; i = e + 1; continue; }
    i += 1;
  }
  return s.length;
}

// Index of the backtick that closes a backtick substitution whose body starts at i (just past the opening one), or -1.
// A backslash escapes the next character, so an escaped \` inside the body is a nested substitution, not the end. Linear.
function findBacktickClose(text, i) {
  for (let j = i; j < text.length;) {
    if (text[j] === '`') return j;
    j += text[j] === '\\' ? 2 : 1;
  }
  return -1;
}
// Body of a backtick substitution as the shell sees it: `\`` `\$` `\\` lose their backslash (so a nested \`…\` becomes a real one).
const unescapeBacktickBody = (b) => b.replace(/\\([`$\\])/g, '$1');

function closeParen(s, i) { // i is just past `$(`; returns the index of the matching `)` or -1
  let depth = 1;
  const pending = [];
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); i = j < 0 ? s.length : j + 1; continue; }
    if (c === '"') { i = skipDq(s, i + 1); continue; }
    if (c === '`') { const j = findBacktickClose(s, i + 1); i = j < 0 ? s.length : j + 1; continue; }
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) { const j = s.indexOf('\n', i); i = j < 0 ? s.length : j; continue; }
    if (c === '<' && s[i + 1] === '<' && s[i + 2] === '<') { i += 3; continue; }
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<' && s[i + 2] !== '(') {
      const hm = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z_]\w*))/.exec(s.slice(i, i + 200));
      if (hm) { pending.push({ tag: hm[2] !== undefined ? hm[2] : (hm[3] !== undefined ? hm[3] : hm[4]), dash: hm[1] === '-' }); i += hm[0].length; continue; }
      i += 2; continue;
    }
    if (c === '\n' && pending.length) {
      i += 1;
      for (const h of pending) {
        while (i < s.length) {
          let e = s.indexOf('\n', i);
          if (e < 0) e = s.length;
          const line = s.slice(i, e);
          i = Math.min(e + 1, s.length);
          if ((h.dash ? line.replace(/^\t+/, '') : line) === h.tag) break;
        }
      }
      pending.length = 0;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth === 0) return i; }
    i += 1;
  }
  return -1;
}

// Bodies of every executed `$(…)` and `` `…` `` in a segment's text (single-quoted spans are data;
// inside double quotes only `'` is literal). Nested substitutions come back through the recursion.
function findSubstitutions(text) {
  const out = [];
  let inD = false;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '\\') { i += 2; continue; }
    if (!inD && c === "'") { const j = text.indexOf("'", i + 1); i = j < 0 ? text.length : j + 1; continue; }
    if (c === '"') { inD = !inD; i += 1; continue; }
    if (c === '`') {
      let j = findBacktickClose(text, i + 1);
      if (j < 0) j = text.length;
      out.push(unescapeBacktickBody(text.slice(i + 1, j)));
      i = j + 1; continue;
    }
    if (c === '$' && text[i + 1] === '(' && text[i + 2] !== '(') {
      const e = closeParen(text, i + 2);
      out.push(text.slice(i + 2, e < 0 ? text.length : e));
      i = e < 0 ? text.length : e + 1; continue;
    }
    i += 1;
  }
  return out;
}

// Flatten `bash -c '…'` bodies and `$(…)` / backtick bodies into extra segments (they are executed).
// One-entry cache: rules 1 and 2 expand the very same executable text in the same hook call (read-only).
let lastExpanded = { text: null, out: null };
let scriptSeq = 0; // one id per parsed script text, so segments of different scripts never share a wait level
const MAX_EXPAND_DEPTH = 5; // `$($($(rail &)))` is 3 deep; deeper nesting is not worth the cost, and stays silent
function expandSegments(text, depth = 0) {
  if (depth === 0 && lastExpanded.text === text) return lastExpanded.out;
  const out = expandSegmentsUncached(text, depth);
  if (depth === 0) lastExpanded = { text, out };
  return out;
}
function expandSegmentsUncached(text, depth) {
  const all = [];
  const sid = (scriptSeq += 1);
  for (const seg of segments(text)) {
    seg.sourceDepth = depth;
    seg.lvl = `${sid}:${seg.lvl}`;
    if (seg.plvl !== null) seg.plvl = `${sid}:${seg.plvl}`;
    all.push(seg);
    if (depth >= MAX_EXPAND_DEPTH) continue;
    const m = SHELL_C_RE.exec(seg.text);
    if (m) all.push(...expandSegments(m[1] !== undefined ? m[1] : m[2], depth + 1).map((x) => ({ ...x, bg: x.bg || seg.bg, sh: true, sub: true })));
    // `python3 -c "import os; os.system('rail &')"`: the string handed to a shell-running call is a script too.
    const im = INTERP_C_RE.exec(seg.text);
    if (im && seg.text.length <= SEG_MAX_TEXT) {
      const body = im[1] !== undefined ? im[1] : im[2];
      SHELL_CALL_RE.lastIndex = 0;
      let cm;
      while ((cm = SHELL_CALL_RE.exec(body)) !== null) {
        const script = cm[2] !== undefined ? cm[2] : cm[3];
        // Popen / spawn return at once, so the child outlives the call even with no `&` in the string —
        // unless the body waits for it (python) or never unref's it (node): same rule as the list form.
        const asyncCall = /Popen|spawn/.test(cm[1]) && childOutlivesCall(cm[1], body, cm.index);
        all.push(...expandSegments(script, depth + 1).map((x) => ({ ...x, bg: x.bg || seg.bg || asyncCall, sh: true, sub: true })));
      }
    }
    if (im && seg.text.length <= SEG_MAX_TEXT) {
      const body = (im[1] !== undefined ? im[1] : im[2]).replace(/\\(["'])/g, '$1');
      LIST_CALL_RE.lastIndex = 0;
      let lm;
      while ((lm = LIST_CALL_RE.exec(body)) !== null) {
        if (!childOutlivesCall(lm[1], body, lm.index)) continue;
        // A lone quoted string (`shell=True` / `{shell: true}`) is a whole script, not one command word.
        if (lm[3] === undefined && lm[2][0] !== '[') {
          all.push(...expandSegments(lm[2].slice(1, -1), depth + 1).map((x) => ({ ...x, bg: true, sh: true, sub: true })));
          continue;
        }
        const words = lm[3] !== undefined ? [...listWords(lm[2]), ...listWords(lm[3])] : listWords(lm[2]);
        if (!words.length) continue;
        all.push(...expandSegments(words.map((w) => (/^[\w./:=@%+,-]+$/.test(w) ? w : `'${w.replace(/'/g, '')}'`)).join(' '), depth + 1)
          .map((x) => ({ ...x, bg: true, sh: true, sub: true })));
      }
    }
    for (const sub of (seg.text.length > SEG_MAX_TEXT ? [] : findSubstitutions(seg.text))) {
      // The body of `$(…)` / backticks is a fresh script: strip ITS heredoc bodies and comments too
      // (`git commit -m "$(cat <<'EOF' … EOF)"` — the outer lexer treats the heredoc as quoted data).
      all.push(...expandSegments(executableText(sub), depth + 1).map((x) => ({ ...x, sh: x.sh || seg.sh, sub: true })));
    }
  }
  return all;
}

const unq = (w) => w.replace(/^['"]|['"]$/g, '');

// Command position of a segment: strips VAR=val assignments and launcher/interpreter prefixes (with
// their flags). Returns { head, detach, rest }: head is the first real command word, detach is true when
// `setsid -f` / `--fork` (a real background fork) was stripped. A bare `nohup X` or `setsid X` runs in the
// FOREGROUND (the tool call waits for it) and is not a detach; only a trailing `&` or `setsid -f` is.
// A command-position redirection word: `>`, `>>`, `>|`, `2>`, `&>`, `&>>`, `<`, `<<<`, `<<`,
// `<<-`, `>&`, `<&`, `<>`, optionally followed directly by its target word. Returns null when
// the word is not a redirection, else { target: true } when the operator stands alone and the
// NEXT word is its file (not the command).
const CMD_REDIR_RE = /^(?:&>>|&>|(?:\d+|&)?(?:<<<|<<-|<<|>>|>\||>&|<&|<>|>|<))(.*)$/s;
function commandRedirect(raw) {
  const m = CMD_REDIR_RE.exec(raw);
  return m ? { target: m[1] === '' } : null;
}
function commandPosition(segText, opts = {}) {
  const toks = opts.words ? null : tokens(segText);
  const w = opts.words || toks.map((t) => opts.decode ? dequote(t.raw) : unq(t.raw));
  const rw = opts.words ? w : toks.map((t) => opts.decode ? dequote(t.raw) : t.masked);
  let detach = false;
  let armStart = false;
  let bg = false; // `coproc`: always asynchronous, but a plain background job (`wait` does see it)
  let i = 0;
  while (i < w.length) {
    const a = w[i];
    const redir = commandRedirect(rw[i]);
    if (redir) {
      if (redir.target) i += 1;
      i += 1; continue;
    }
    if (/^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(a) || KEYWORDS.has(a)) { i += 1; continue; }
    if (a === 'coproc') {
      bg = true; i += 1;
      if (/^[A-Za-z_]\w*$/.test(w[i] || '') && w[i + 1] === '{') i += 1; // `coproc NAME { … }`
      continue;
    }
    // `case $x in a) CMD` and later arms `b) CMD`: skip the `case … in` head and the arm label.
    if (a === 'case') {
      const k = w.indexOf('in', i + 1);
      if (k < 0) return { head: null, detach, bg, rest: [] };
      i = k + 1; armStart = true; continue;
    }
    // A label right after `case … in` is always a label (even `dispatch-review.sh)`); at the start of a later
    // arm's segment it is one unless it is a bare rail path.
    if (/^\(?[^()]*\)$/.test(a) && (armStart || (i === 0 && !isRail(a.replace(/\)+$/, ''))))) { i += 1; armStart = false; continue; }
    armStart = false;
    const base = a.replace(/^.*\//, '');
    if (PREFIX_CMDS.has(base) && !(opts.retain && opts.retain.has(base))) {
      i += 1;
      let positional = POSITIONAL[base] || 0;
      while (i < w.length && /^-/.test(w[i])) {
        if (base === 'taskset' && (w[i] === '-c' || w[i] === '--cpu-list')) positional = 0;
        if (VALUE_FLAGS[base] && VALUE_FLAGS[base].has(w[i])) i += 1;
        if (i >= w.length) break;
        if (base === 'setsid' && (w[i] === '-f' || w[i] === '--fork')) detach = true;
        if (/^-[a-zA-Z]*c$/.test(w[i]) && ['bash', 'sh', 'zsh', 'dash'].includes(base)) return { head: null, detach, bg, rest: [] };
        i += 1;
      }
      i = Math.min(w.length, i + positional);
      if (base === 'timeout' && i < w.length && /^\d/.test(w[i])) i += 1; // the duration
      continue;
    }
    return { head: a.replace(/\)+$/, ''), detach, bg, rest: w.slice(i + 1) };
  }
  return { head: null, detach, bg, rest: [] };
}

function isRail(head) {
  // `dispatch-<rail>.test.sh` never matches: the pattern needs the exact `<name>.sh|js` tail.
  return !!head && RAIL_PATH_RE.test(head);
}

// Shell word -> the string the command receives (quotes removed, `\x` unescaped). Variables stay as `$name`.
function dequote(w) {
  let out = '';
  for (let i = 0; i < w.length; i += 1) {
    const c = w[i];
    if (c === "'") { const j = w.indexOf("'", i + 1); const e = j < 0 ? w.length : j; out += w.slice(i + 1, e); i = e; continue; }
    if (c === '"') {
      i += 1;
      for (; i < w.length && w[i] !== '"'; i += 1) {
        if (w[i] === '\\' && /["\\$`]/.test(w[i + 1] || '')) i += 1;
        out += w[i];
      }
      continue;
    }
    if (c === '\\' && i + 1 < w.length) { i += 1; out += w[i]; continue; }
    out += c;
  }
  return out;
}

const SHELL_RE = '(?:\\S*\\/)?(?:bash|sh|zsh|dash)';
const SAME_FILE = (a, b) => a.replace(/^\.\//, '') === b.replace(/^\.\//, '');

// Does some segment of the call execute `file` (`./f`, `bash f`, `source f`, `. f`)?
function executesFile(segs, file) {
  return segs.some((sg) => {
    const w = tokens(sg.text).map((t) => dequote(t.raw));
    const k = w.findIndex((x) => !/^[A-Za-z_]\w*=/.test(x));
    if (k < 0) return false;
    if (SAME_FILE(w[k], file)) return true;
    const h = w[k].replace(/^.*\//, '');
    if (['bash', 'sh', 'zsh', 'dash'].includes(h) || w[k] === 'source' || w[k] === '.') {
      return w.slice(k + 1).some((x) => !x.startsWith('-') && SAME_FILE(x, file));
    }
    return false;
  });
}

// Heredoc bodies the call RUNS: fed straight to a shell (`bash <<EOF`, `cat <<EOF | bash`), or written to a file
// (`cat > f <<EOF`) that another segment then executes. A heredoc that is only data (never run) is not returned.
function runHeredocBodies(raw, segs) {
  return runHeredocBodiesMeta(raw, segs).map((h) => h.body);
}

// Does this heredoc intro line feed its body to a shell? Judged on the quote-aware segments of the line: the segment that
// carries the (unquoted) `<<` must itself start with the shell word (so a `bash` inside quotes, `$( )` or before a
// quoted `;` never counts), or a later member of its pipeline must be a shell (`cat <<EOF | bash`).
function introRunsShell(intro) {
  const segs = segments(intro);
  const k = segs.findIndex((sg) => /<<(?!<)/.test(maskQuotes(sg.text)));
  if (k < 0) return false;
  const direct = new RegExp(`^(?:(?:sudo|env|time|exec|nohup|setsid)\\s+)*${SHELL_RE}\\b(?![^<]*\\s-c\\b)[^<|;&]*<<`);
  if (direct.test(maskQuotes(segs[k].text))) return true;
  const piped = new RegExp(`^(?:(?:sudo|env|exec)\\s+)*${SHELL_RE}\\b`);
  for (let j = k + 1; j < segs.length && segs[j - 1].pipe; j += 1) if (piped.test(maskQuotes(segs[j].text))) return true;
  return false;
}

function heredocRuns(intro, segs) {
  if (introRunsShell(intro)) return { runs: true, file: null };
  const fm = /(?:>>?|\btee(?:\s+-a)?)\s*(?:"([^"]+)"|'([^']+)'|([^\s<>|;&]+))/.exec(intro);
  const file = (fm && (fm[1] || fm[2] || fm[3])) || null;
  return { runs: !!file && executesFile(segs, file), file };
}

// Same, with where the body is run from: `op` is the `<<TAG` operator text, `file` the script file it was written to
// (null when fed straight to a shell), so the caller can find the segment that runs it.
function runHeredocBodiesMeta(raw, segs) {
  const out = [];
  const lines = String(raw).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const m = /<<(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_]\w*))/.exec(lines[i]);
    if (!m || lines[i][m.index + 2] === '<') continue;
    const tag = m[2] || m[3] || m[4];
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j += 1) { if ((m[1] ? lines[j].replace(/^\t+/, '') : lines[j]) === tag) break; body.push(lines[j]); }
    const { runs, file } = heredocRuns(lines[i], segs);
    if (runs) out.push({ body: body.join('\n'), op: m[0], file });
    i = j;
  }
  return out;
}

// Array assignment bodies (spanning lines) hold words, not commands: blank them out, but keep the
// command substitutions inside (`a=( $(…) )`, backticks, `<(…)` already rewritten to `$(`).
// One linear pass, no regex backtracking and no fixed look-back: a small state machine recognises the target
// `NAME`, `NAME+`, `NAME[subscript]` (any length) at a word start, and enters the body only on `=(`.
// Quote-aware preprocessing for the secret-print rule.
// ONE linear scan decides, for every character, whether it is live shell syntax:
//   0 live (command position syntax)   1 inside double quotes (data, but `$(` and backticks still run)
//   2 literal (single-quoted, or escaped by a backslash)
// `$(…)` and backticks open a nested live region, also inside double quotes. Every preprocessor below recognises its own
// opener (`<(`, `=(`, `((`) only at a live position, so quoted text such as `echo "(("; ls` is never rewritten or swallowed.
function quoteMask(text) {
  const n = text.length;
  const m = new Uint8Array(n);
  const stack = [{ k: 'code', d: 0 }]; // k: code | dq | bt ; d: paren depth inside a code region
  let i = 0;
  while (i < n) {
    const top = stack[stack.length - 1];
    const c = text[i];
    if (top.k === 'dq') {
      if (c === '\\') {
        if (i + 1 < n && '"$`\\'.includes(text[i + 1])) { m[i] = 2; m[i + 1] = 2; i += 2; } else { m[i] = 1; i += 1; }
        continue;
      }
      if (c === '"') { m[i] = 1; stack.pop(); i += 1; continue; }
      if (c === '$' && text[i + 1] === '(') { m[i] = 1; m[i + 1] = 1; stack.push({ k: 'code', d: 1 }); i += 2; continue; }
      if (c === '`') { m[i] = 1; stack.push({ k: 'bt', d: 0 }); i += 1; continue; }
      m[i] = 1; i += 1;
      continue;
    }
    if (c === '\\') { m[i] = 2; if (i + 1 < n) m[i + 1] = 2; i += 2; continue; }
    if (c === "'") {
      const e = text.indexOf("'", i + 1);
      const end = e < 0 ? n - 1 : e;
      for (let k = i; k <= end; k += 1) m[k] = 2;
      i = end + 1;
      continue;
    }
    if (c === '"') { m[i] = 1; stack.push({ k: 'dq', d: 0 }); i += 1; continue; }
    if (c === '`') {
      if (top.k === 'bt') stack.pop(); else stack.push({ k: 'bt', d: 0 });
      i += 1;
      continue;
    }
    if (c === '$' && text[i + 1] === '(') { stack.push({ k: 'code', d: 1 }); i += 2; continue; }
    if (c === '(') top.d += 1;
    else if (c === ')' && top.d > 0) { top.d -= 1; if (top.d === 0 && top.k === 'code' && stack.length > 1) stack.pop(); }
    i += 1;
  }
  return m;
}

// Rewrite `<(` / `>(` (process substitution) to `$(` at live positions only.
function rewriteProcSubst(text) {
  if (!/[<>]\(/.test(text)) return text;
  const m = quoteMask(text);
  let out = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if ((c === '<' || c === '>') && text[i + 1] === '(' && m[i] === 0 && m[i + 1] === 0) { out += ' $('; i += 2; continue; }
    out += c; i += 1;
  }
  return out;
}

// Arithmetic contexts `(( … ))`, `$(( … ))`, `for (( … ))`: the words inside are variables, not commands. Blank the
// construct but keep the `$(…)` / backtick substitutions inside it, which do run. `( (ls) )` (space between) stays a subshell.
function stripArithmetic(text) {
  if (text.indexOf('((') < 0) return text;
  const m = quoteMask(text);
  const n = text.length;
  let out = '';
  let last = 0;
  for (let i = text.indexOf('(('); i >= 0 && i < n; i = text.indexOf('((', i + 1)) {
    if (i < last) continue;
    const dollar = text[i - 1] === '$' && m[i - 1] < 2;
    if (!((m[i] === 0 && m[i + 1] === 0) || (dollar && m[i] < 2))) continue; // quoted `((` is text
    const body = scanBody(text, m, i + 2, 2);
    if (body.unclosed) break; // never drop an unterminated tail: the later rules still inspect it as written
    out += `${text.slice(last, dollar ? i - 1 : i)} ${body.kept} 0 `;
    last = body.end;
    i = Math.max(i, body.end - 1);
  }
  return out + text.slice(last);
}

// Shared body scanner for `=(` arrays and `((` arithmetic: from `start` with `depth` open parentheses, returns
// { kept, end }: `end` is just past the closing `)`, `kept` the substitutions (`$(…)`, backticks) that really run.
// Only live parentheses count; literal (quoted or escaped) characters are skipped.
function scanBody(text, m, start, depth) {
  let kept = '';
  let d = depth;
  let j = start;
  const n = text.length;
  while (j < n && d > 0) {
    const ch = text[j];
    if (m[j] === 2) { j += 1; continue; }
    if (ch === '$' && text[j + 1] === '(') {
      const e = closeParen(text, j + 2);
      if (e < 0) return { kept, end: n, unclosed: true };
      kept += ` ${text.slice(j, e + 1)} `;
      j = e + 1;
      continue;
    }
    if (ch === '`') {
      const e = findBacktickClose(text, j + 1);
      if (e < 0) return { kept, end: n, unclosed: true };
      kept += ` ${text.slice(j, e + 1)} `;
      j = e + 1;
      continue;
    }
    if (m[j] === 0) {
      if (ch === '(') d += 1;
      else if (ch === ')') d -= 1;
    }
    j += 1;
  }
  return { kept, end: Math.min(j, n), unclosed: d > 0 };
}

// Array assignments `a=( … )` hold words, not commands: blank the body, keep its running substitutions. A small state
// machine recognises the target `NAME`, `NAME+`, `NAME[subscript]` (any length) at a live word start and enters the body
// only on a live `=(`. Linear.
const ARR_BOUNDARY = /[\s;&|(){}]/;
function stripArrayAssigns(text) {
  if (text.indexOf('=(') < 0) return text;
  const m = quoteMask(text);
  let out = '';
  let last = 0;
  let st = 0; // 0 word start · 1 identifier · 2 inside [subscript] · 3 after ] · 4 after + · 5 not an array target (skip word)
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (st === 2) {
      if (m[i] !== 0) continue;
      if (c === '[') depth += 1;
      else if (c === ']') { depth -= 1; if (depth === 0) st = 3; }
      continue;
    }
    if (m[i] !== 0) { st = 5; continue; } // a quoted or escaped character: not a plain assignment target
    if (ARR_BOUNDARY.test(c)) { st = 0; continue; }
    if (st === 0) { st = /[A-Za-z_]/.test(c) ? 1 : 5; continue; }
    if (st === 5) continue;
    if (st === 1 && /\w/.test(c)) continue;
    if (c === '[' && st === 1) { st = 2; depth = 1; continue; }
    if (c === '+' && (st === 1 || st === 3)) { st = 4; continue; }
    if (c !== '=' || text[i + 1] !== '(' || m[i + 1] !== 0) { st = 5; continue; }
    const body = scanBody(text, m, i + 2, 1);
    if (body.unclosed) break; // keep the unterminated tail as written
    out += `${text.slice(last, i)}= ${body.kept}`;
    last = body.end;
    i = body.end - 1;
    st = 0;
  }
  return out + text.slice(last);
}

const REDIR_RE = /^(?:\d+|&)?(?:>>|>\||>&|&>|>|<&|<)(.*)$/;

// Rule 5 (rm-var-target): a recursive `rm` (-r -R -rf -fr -Rf --recursive, flags before or after the targets, any
// prefix command such as sudo/env/nice) with a target word that expands at run time: `$VAR`, `${VAR}`, `$(…)`,
// a backtick. The deletion then depends on state the reader of the command cannot see. Rules run on EXECUTABLE
// text: quoted-heredoc bodies, comments, single-quoted and ANSI-C words are inert and never count; `$(…)` bodies,
// `bash -c` strings and function-less segments are scanned like any other segment. Non-recursive `rm $F` passes.
// The advice never says to mv a target into a trash dir: moving frees no disk. An infra sweeper clears scratchpad trash
// dirs, but that is a last line of defence, not a normal way to delete.
function wordExpands(raw) {
  // Drop what the shell never expands: `\$`, `\``, single-quoted spans, ANSI-C `$'…'`; what is left is live text.
  const live = raw.replace(/\\[\s\S]/g, '').replace(/\$'[^']*'/g, '').replace(/'[^']*'/g, '');
  return /\$[A-Za-z_{(0-9@*#?!$-]|`/.test(live);
}

// A redirection word: `>`, `>>`, `2>`, `&>`, `<`, `<<<`, `>&2`, `2>&1`, `>"$LOG"`. Returns null when the word is not one,
// else { target: true } when the operator stands alone and the NEXT word is its file (not an rm target).
function redirectWord(raw) {
  return commandRedirect(raw);
}

// Parse a non-expanding target token (`!wordExpands(raw)`): expand a leading unquoted `~` (`~` or `~/…`), strip
// quotes/escapes, and detect unquoted glob characters (`*`, `?`, `[`).
function parseRmLiteralWord(raw, homedir) {
  const cleanHome = typeof homedir === 'string' && homedir.length > 1 ? homedir.replace(/\/+$/, '') : (homedir || '');
  const segs = [{ text: '', glob: false }];
  const appendStr = (s, isGlob) => {
    for (let k = 0; k < s.length; k += 1) {
      const ch = s[k];
      if (ch === '/') segs.push({ text: '', glob: false });
      else {
        const cur = segs[segs.length - 1];
        cur.text += ch;
        if (isGlob) cur.glob = true;
      }
    }
  };
  let i = 0;
  if (raw === '~' && cleanHome) {
    appendStr(cleanHome, false);
    i = 1;
  } else if (raw.startsWith('~/') && cleanHome) {
    appendStr(cleanHome, false);
    segs.push({ text: '', glob: false });
    i = 2;
  }
  while (i < raw.length) {
    const c = raw[i];
    if (c === '$' && raw[i + 1] === "'") {
      i += 2;
      while (i < raw.length && raw[i] !== "'") {
        if (raw[i] === '\\' && i + 1 < raw.length) i += 1;
        appendStr(raw[i], false);
        i += 1;
      }
      i += 1;
      continue;
    }
    if (c === "'") {
      const end = raw.indexOf("'", i + 1);
      const stop = end < 0 ? raw.length : end;
      appendStr(raw.slice(i + 1, stop), false);
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      while (i < raw.length && raw[i] !== '"') {
        if (raw[i] === '\\' && /["\\$`]/.test(raw[i + 1] || '')) i += 1;
        appendStr(raw[i], false);
        i += 1;
      }
      i += 1;
      continue;
    }
    if (c === '\\' && i + 1 < raw.length) {
      i += 1;
      appendStr(raw[i], false);
      i += 1;
      continue;
    }
    if (c === '/') {
      segs.push({ text: '', glob: false });
      i += 1;
      continue;
    }
    appendStr(c, c === '*' || c === '?' || c === '[');
    i += 1;
  }
  const text = segs.map((s) => s.text).join('/');
  const trailingSlash = text.length > 1 && text.endsWith('/');
  const gi = segs.findIndex((s) => s.glob);
  if (gi < 0) {
    return { raw, text, trailingSlash, hasGlob: false, literalParent: null, climbAfterGlob: false };
  }
  const climbAfterGlob = segs.slice(gi + 1).some((s) => s.text === '..');
  const prefix = segs.slice(0, gi).map((s) => s.text);
  let literalParent;
  if (prefix.length === 0) literalParent = '.';
  else if (prefix.length === 1 && prefix[0] === '') literalParent = '/';
  else literalParent = prefix.join('/');
  return { raw, text, trailingSlash, hasGlob: true, literalParent, climbAfterGlob };
}

function stepCd(seg, curCwd, homedir) {
  const { head, rest } = commandPosition(seg.text);
  if (!head) return curCwd;
  const name = dequote(head);
  if (name === 'popd') return null;
  if (name !== 'cd' && name !== 'pushd') return curCwd;
  const rawRest = rest.length ? tokens(seg.text).map((t) => t.raw).slice(-rest.length) : [];
  let afterDd = false;
  let skipNext = false;
  const args = [];
  for (const w of rawRest) {
    if (skipNext) { skipNext = false; continue; }
    const redir = redirectWord(w);
    if (redir) { skipNext = redir.target; continue; }
    const bare = dequote(w);
    if (!afterDd && bare === '--') { afterDd = true; continue; }
    if (!afterDd && bare.length > 1 && bare.startsWith('-')) continue;
    args.push(w);
  }
  if (args.length === 0) return name === 'cd' ? (homedir || null) : null;
  const target = args[0];
  if (dequote(target) === '-' || wordExpands(target)) return null;
  const parsed = parseRmLiteralWord(target, homedir);
  if (!parsed.text || parsed.hasGlob) return null;
  if (path.isAbsolute(parsed.text)) return path.resolve(parsed.text);
  return curCwd ? path.resolve(curCwd, parsed.text) : null;
}

// Reuse the guard's lexer, segment expansion and prefix handling. No files or commands are opened here.
const SECRET_RETAIN = new Set(['env', 'bash', 'sh', 'dash', 'zsh']);
const SECRET_READERS = new Set(['cat', 'less', 'more', 'head', 'tail', 'bat', 'sed', 'awk', 'grep', 'egrep', 'rg', 'ugrep']);
const SECRET_GREP = new Set(['grep', 'egrep', 'rg', 'ugrep']);
const SECRET_GREP_NAME = /(?:^|[^A-Za-z0-9])(?:PASSWORD|PASSWD|SECRET|TOKEN|KEY)(?=$|[^A-Za-z0-9])/i;
// A key word glued to a quote and a mandatory letter (`key"s"`): a split literal, relevant only for a walk of a code directory.
const SPLIT_WORD_RE = /(?:PASSWORD|PASSWD|SECRET|TOKEN|KEY)["'][A-Za-z0-9](?![*?{\\])/gi;
const CODE_DIRS = new Set(['bin', 'src', 'lib', 'scripts', 'hooks', 'test', 'tests']);
// Program source and documents. Data and settings formats (json, yaml, conf, txt, log, no extension) are not here.
const SOURCE_EXT = '(?:m?js|cjs|tsx?|jsx|py|sh|bash|rs|go|rb|java|cc?|h|[ch]pp|md|rst|tsv|bats)';
const SOURCE_EXT_RE = new RegExp(`\\.(?:${SOURCE_EXT}|\\{${SOURCE_EXT}(?:,${SOURCE_EXT})*\\})$`, 'i');
const SECRET_STEM_RE = new RegExp(`^(?:secrets?|credentials?)\\.${SOURCE_EXT}$`, 'i');
const WIRING_DIRS = new Set(['hooks', 'scripts']);
const CONFIGISH_RE = /conf|cfg|setting|secret|cred|passw|token|key|env|auth|login|account|local|prod|deploy|database|(?:^|[_.-])db|define|const|param|service|firebase|user/i;
// Repo-relative path of a tracked .php / .json that is program code or code wiring, not settings or credentials.
function codeShape(rel) {
  const parts = rel.split('/');
  if (parts.some((p) => p === '')) return false;
  const base = parts.pop();
  if ([...parts, base].some((p) => p.startsWith('.')) || namesSecret(rel)) return false;
  const m = /^(.+)\.(php|json)$/i.exec(base);
  if (!m || CONFIGISH_RE.test(m[1]) || parts.some((p) => CONFIGISH_RE.test(p))) return false;
  return m[2].toLowerCase() === 'php' ? parts.some((p) => CODE_DIRS.has(p)) : WIRING_DIRS.has(parts[parts.length - 1]);
}
const trackedCodeCache = new Map();
let trackedCodeBudget = 40;
function trackedCode(abs) {
  const base = path.basename(abs);
  if (!/\.(?:php|json)$/i.test(base)) return false;
  if (trackedCodeCache.has(abs)) return trackedCodeCache.get(abs);
  if (trackedCodeBudget <= 0) return false;
  trackedCodeBudget -= 1;
  let result = false;
  try {
    const out = require('child_process').execFileSync('git', ['-c', 'core.fsmonitor=false', '--literal-pathspecs', '-C', path.dirname(abs), 'ls-files', '--full-name', '--error-unmatch', '--', base], { encoding: 'utf8', timeout: 500, stdio: ['ignore', 'pipe', 'ignore'] });
    result = codeShape(out.replace(/\n$/, ''));
  } catch { result = false; }
  trackedCodeCache.set(abs, result);
  return result;
}
const SECRET_MESSAGE = '這個指令會印出秘密。要檢查設定，請用 safe-inspect（自動遮罩），或用 grep -c / -l 只看有沒有、在哪一行。整行指令一起判斷：同一行若也在建檔或寫檔，請把建檔和讀取拆成兩次執行。';
// guardmsg4b (01MAHJ9DHE0ZHNA2NJV09P8M1R): ONE extra sentence, appended to SECRET_MESSAGE only
// when the denied command is a recursive key-name search over the WHOLE current directory.
const SECRET_KEY_WALK_HINT = '搜原始碼用 git grep，或加 --include 指定副檔名。';
// Set by the grep branch of secretWords for exactly that case, read by detectSecretPrint.
let secretKeyWalkDeny = false;
function secretPath(word) {
  const base = path.posix.basename(word);
  return /^(?:\.env(?:\..*)?|.*\.env|config_main\.php|dbdef\.h|.*\.(?:pem|key|token)|auth\.json|\.netrc|\.pgpass|my\.cnf)$/i.test(base)
    // A source file or document that merely has the word in its name is not a credential file; secrets.py is.
    || (/^(?:credentials.*|.*secret.*)$/i.test(base) && !SOURCE_EXT_RE.test(base))
    || SECRET_STEM_RE.test(base)
    || (/^id_/.test(base) && !/\.pub$/.test(base))
    || /(?:^|\/)[^/]+\.service\.d\/[^/]+$/.test(word)
    || /(?:^|\/)systemd\/[^/]+\/[^/]+\.conf$/.test(word);
}
// ---- What does a key-name search read? Positive list: anything not recognised here stays denied. ----
// No file is opened; only the words of the command are judged.
function isSourcePath(word) {
  return /^(?:[^$`<>\n]|\$\w+|\$\{\w+\})+$/.test(word) && SOURCE_EXT_RE.test(word) && !namesSecret(word);
}
// A path or pathspec that may name a credential file (globs dropped, so `.env*` counts), with or without `rev:`.
function namesSecret(word) {
  return [word, word.replace(/^(?::\([^)]*\)|[^:]*:)/, '')].some((w) => secretPath(w) || secretPath(w.replace(/[*?]+/g, '')));
}
// Is the pattern after the VALUE? Within one alternation branch, everything behind the key name must be readable as text that
// cannot match = or : (a literal separator may follow, with literal text only behind it). Anything else counts as value-seeking.
const PATTERN_PART_RE = /\\[\s\S]|\[\^?\]?(?:\[[:.=][^\]]*\]|[^\]\\]|\\[\s\S])*\]|\(\?:|[\s\S]/g;
const PLAIN_CLASS_RE = /^\[(?:a-z|A-Z|0-9|\[:(?:space|blank|alnum|alpha|digit):\]|[A-Za-z0-9_ ])+\]$/;
function seeksValue(pattern) {
  const branches = [''];
  let plain = 0; // ( ) and \( \) are counted apart: which of them groups depends on the regex dialect
  let escaped = 0;
  for (const part of pattern.match(PATTERN_PART_RE) || []) {
    if (part === '(' || part === '(?:') plain += 1;
    else if (part === ')') plain = Math.max(0, plain - 1);
    else if (part === '\\(') escaped += 1;
    else if (part === '\\)') escaped = Math.max(0, escaped - 1);
    if (part === '\n' || (/^\\?\|$/.test(part) && !plain && !escaped)) branches.push('');
    else branches[branches.length - 1] += part;
  }
  return branches.some((b) => {
    const m = /(?:PASSWORD|PASSWD|SECRET|TOKEN|KEY)([\s\S]*)$/i.exec(b);
    if (!m) return false;
    let separated = false;
    const parts = m[1].match(PATTERN_PART_RE) || [];
    return parts.some((part, i) => {
      if (/^\\?[=:]$/.test(part)) { separated = true; return false; }
      if (part === '$') return i + 1 < parts.length && !/^\\?[|)]$/.test(parts[i + 1]); // an anchor, not a shell variable
      if (separated) return !/^(?:[^\\.*+?[\](){}|^`]|[)|]|\\[^\w+?(){}|])$/.test(part);
      if (/^\\?\)$/.test(part)) return /^(?:[*+{]|\\[+{])/.test(parts[i + 1] || ''); // a repeated group can come back to a separator
      if (part === '(' && parts[i + 1] === '?') return true; // lookaround or inline option
      if (part.length === 1) return /[.[`\\]/.test(part);
      return part !== '(?:' && !/^\\(?:[bBswd]|[^\w])$/.test(part) && !PLAIN_CLASS_RE.test(part);
    });
  });
}
const GREP_BOOL_LONG = new Set(['line-number', 'ignore-case', 'no-ignore-case', 'word-regexp', 'line-regexp', 'extended-regexp', 'fixed-strings',
  'basic-regexp', 'perl-regexp', 'no-messages', 'with-filename', 'no-filename', 'invert-match', 'text', 'smart-case', 'case-sensitive',
  'heading', 'no-heading', 'no-ignore', 'hidden', 'column', 'trim', 'color', 'colour', 'binary-files', 'line-buffered', 'initial-tab']);
const GREP_GIT_LONG = new Set(['cached', 'break', 'full-name', 'show-function', 'function-context', 'all-match', 'and', 'or', 'not', 'recurse-submodules']);
const GREP_NAMES_LONG = new Set(['files-with-matches', 'files-without-match', 'count', 'count-matches', 'quiet', 'silent', 'name-only']);
const GREP_VALUE_LONG = new Set(['regexp', 'file', 'max-count', 'max-depth', 'after-context', 'before-context', 'context', 'max-columns',
  'glob', 'iglob', 'type', 'type-not', 'include', 'exclude', 'exclude-dir']);
// rg types that hold source or documents only. sh (.bashrc, .profile) and java (.properties) are wider, so they stay out.
const RG_SOURCE_TYPES = new Set(['js', 'ts', 'py', 'python', 'rust', 'go', 'c', 'cpp', 'md', 'markdown']);
// Options, patterns, files and scope of a grep-family command, or null when any option is not known.
function grepScope(name, args, git = false) {
  const rg = name === 'rg';
  const bools = rg ? 'nNHIiSswxvFPUua0pL' : git ? 'nhHiwxvaIEFGPpWrz' : 'nHhiwxsvaEFGPIzZTbuU';
  const namesOnly = rg ? 'lcq' : 'lLcq';
  const values = `mABCef${rg ? 'gtTdM' : git ? '' : 'dD'}`;
  const out = { files: [], patterns: [], scopes: [], recursive: rg, names: false, only: false, unread: false, fixed: false, line: false, fn: false, context: false, noFn: false, invert: false, nullOut: false, noLine: false, nullData: false };
  const words = [];
  let given = false;
  let fixed = false;
  let regex = false;
  const value = (key, v) => {
    if (key === 'e' || key === 'regexp') { given = true; out.patterns.push(v); }
    else if (key === 'f' || key === 'file') { given = true; out.files.push(v); out.unread = true; }
    else if (['g', 'glob', 'iglob', 'include'].includes(key)) { if (!v.startsWith('!')) out.scopes.push(isSourcePath(v)); }
    else if (key === 't' || key === 'type') out.scopes.push(RG_SOURCE_TYPES.has(v));
  };
  let options = true;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const redirect = REDIR_RE.exec(a);
    if (redirect) {
      const target = redirect[1] || args[i += 1] || '';
      if (/^(?:\d+)?</.test(a)) out.files.push(target);
      continue;
    }
    if (!options || !a.startsWith('-')) { words.push(a); continue; }
    if (a === '--') { options = false; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const long = a.slice(2, eq < 0 ? undefined : eq);
      if (/^(?:extended|basic|perl)-regexp$/.test(long)) regex = true;
      if (['after-context', 'before-context', 'context'].includes(long)) out.context = true;
      if (long === 'no-filename') out.noFn = true;
      if (long === 'no-line-number') out.noLine = true;
      if (long === 'function-context' || long === 'show-function') out.context = true;
      if (long === 'invert-match') out.invert = true;
      if (GREP_VALUE_LONG.has(long)) value(long, eq < 0 ? args[i += 1] || '' : a.slice(eq + 1));
      else if (GREP_NAMES_LONG.has(long)) out.names = true;
      else if (long === 'only-matching') out.only = true;
      else if (long === 'line-number') out.line = true;
      else if (long === 'with-filename') out.fn = true;
      else if (['after-context', 'before-context', 'context'].includes(long)) out.context = true;
      else if (!rg && /^(?:dereference-)?recursive$/.test(long)) out.recursive = true;
      else if (long === 'fixed-strings') fixed = true;
      else if (long === 'invert-match') out.invert = true;
      else if (!GREP_BOOL_LONG.has(long) && !(git && GREP_GIT_LONG.has(long))) return null;
      continue;
    }
    if (/^-\d+$/.test(a)) { out.context = true; continue; }
    if (a === '-') return null;
    for (let k = 1; k < a.length; k += 1) {
      const ch = a[k];
      if (values.includes(ch)) { if ('ABC'.includes(ch)) out.context = true; value(ch, a.slice(k + 1) || args[i += 1] || ''); break; }
      if (/[EGP]/.test(ch)) regex = true; // with -F as well, which one wins is not certain
      if (namesOnly.includes(ch)) out.names = true;
      else if (ch === 'n') out.line = true;
      else if (ch === 'H') out.fn = true;
      else if (ch === 'h') out.noFn = true;
      else if (ch === 'v') out.invert = true;
      else if (ch === 'Z' || ch === '0') out.nullOut = true;
      else if (rg && ch === 'I') out.noFn = true;
      else if (rg && ch === 'N') out.noLine = true;
      else if (rg && ch === 'p') out.noFn = true;
      else if (git && (ch === 'W' || ch === 'p')) out.context = true;
      else if (ch === 'z') out.nullData = true;
      else if ('ABC'.includes(ch)) out.context = true;
      else if (ch === 'o') out.only = true;
      else if (ch === 'F') fixed = true;
      else if (!rg && !git && /[rR]/.test(ch)) out.recursive = true;
      else if (ch === 'v') out.invert = true;
      else if (!bools.includes(ch)) return null;
    }
  }
  out.fixed = fixed && !regex;
  if (!given && words.length) out.patterns.push(words.shift());
  out.files.push(...words);
  return out;
}
// `kind(word)` is one stat of an operand: 'file', 'dir', 'other' (a link to something that is not source) or null (unknown).
const unknownKind = () => null;
function isSourceFile(word, kind, mustExist = false) {
  if (!isSourcePath(word)) return false;
  const k = kind(word);
  return k === 'file' || (k === null && !mustExist);
}
// Every place this grep reads is source: named files (a walk needs them proved to be files, not directories named x.js),
// or a walk that --include / -g / -t limits to source.
function grepReadsSource(scope, kind) {
  if (scope.files.length && scope.files.every((f) => isSourceFile(f, kind, scope.recursive) || kind(f) === 'tracked')) return true;
  return scope.recursive && scope.scopes.length > 0 && scope.scopes.every(Boolean)
    && scope.files.every((f) => (isSourcePath(f) && kind(f) !== 'other' && kind(f) !== 'tracked')
      || (kind(f) !== 'file' && kind(f) !== 'other' && kind(f) !== 'tracked' && !/\$[({]|[`<>\n]/.test(f) && !namesSecret(f) && !/\.[A-Za-z]\w*$/.test(path.posix.basename(f))));
}
// Downstream proof that a grep's output is cut to file:line before it reaches the transcript:
// `cut -d: -f1,2` / `-f1` or `awk -F: '{print $1":"$2}'` (head/tail in between do not undo it).
// Any other stage, a range, a char/byte cut, or a delimiter other than ':' leaves the content reachable.
function trimmedCut(rest) {
  let delim = null; let fields = null;
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '2>&1' || a === '2>/dev/null') continue;
    if (REDIR_RE.test(a) || !a.startsWith('-')) return false;
    if (a === '-s') continue;
    if (a === '-d') { delim = rest[++i]; continue; }
    if (a.startsWith('-d')) { delim = a.slice(2); continue; }
    if (a === '-f') { fields = rest[++i]; continue; }
    if (a.startsWith('-f')) { fields = a.slice(2); continue; }
    return false;
  }
  return delim === ':' && !!fields && fields.split(',').every((f) => /^\d+$/.test(f) && Number(f) >= 1 && Number(f) <= 2);
}
function trimmedAwk(rest) {
  let delim = null; const words = [];
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '2>&1' || a === '2>/dev/null') continue;
    if (REDIR_RE.test(a)) return false;
    if (a === '-F') { delim = rest[++i]; continue; }
    if (a.startsWith('-F')) { delim = a.slice(2); continue; }
    if (a.startsWith('-')) return false;
    words.push(a);
  }
  return delim === ':' && words.length === 1
    && /^\{\s*print\s+\$1(?:\s*":"\s*\$2|\s*,\s*\$2)?\s*\}$/.test(words[0]);
}
// The awk program must reach awk verbatim: a double-quoted or unquoted program's $1/$2 are
// expanded by the shell first, so only a single-quoted program token is accepted, checked on
// the raw (still-quoted) tokens.
function rawAwkProgramOk(text) {
  const toks = tokens(text);
  let delim = null; let program = null;
  for (let i = 1; i < toks.length; i += 1) {
    const a = toks[i].raw;
    if (a === '2>&1' || a === '2>/dev/null') continue;
    if (REDIR_RE.test(a)) return false;
    if (a === '-F') { delim = toks[++i] && toks[i].raw; continue; }
    if (a.startsWith('-F')) { delim = a.slice(2); continue; }
    if (a.startsWith('-') || program !== null) return false;
    program = a;
  }
  return delim === ':' && program !== null && /^'[^']*'$/.test(program)
    && /^\{\s*print\s+\$1(?:\s*":"\s*\$2|\s*,\s*\$2)?\s*\}$/.test(program.slice(1, -1));
}
// head/tail between the grep and the cut only preserve whole lines: -n / -<count> by line.
// -c/--bytes cuts by byte and can eat the file:line prefix, leaving an undelimited secret line.
function lineOnlyHeadTail(rest) {
  for (let k = 0; k < rest.length; k += 1) {
    const a = rest[k];
    if (a === '2>&1' || a === '2>/dev/null') continue;
    if (a === '-n') { if (!/^\d+$/.test(rest[++k] || '')) return false; continue; }
    if (/^-n\d+$/.test(a) || /^-\d+$/.test(a)) continue;
    return false;
  }
  return true;
}
function downstreamTrimmed(segs, i) {
  // A stdout redirection on the grep itself sends the whole lines elsewhere before the pipe:
  // `grep -rn TOKEN hooks > /dev/stderr | cut …` leaves the cut with nothing and prints everything.
  // A redirection may sit before the command word too (`> /dev/stderr grep …`), which
  // commandPosition skips, so scan every raw token of the grep and of each pass-through stage.
  const stdoutRedirected = (text) => tokens(text).some((t) => /^(?:&|0*1)?(?:>>?|<>)/.test(t.raw));
  if (stdoutRedirected(segs[i].text)) return false;
  for (let j = i; segs[j] && segs[j].pipe; j += 1) {
    const next = segs[j + 1];
    if (!next || next.cond || next.lvl !== segs[j].lvl || next.list !== segs[j].list) return false;
    if (stdoutRedirected(next.text)) return false;
    const { head, rest } = commandPosition(next.text, { decode: true });
    const name = path.posix.basename(head || '');
    if (name === 'cut' && trimmedCut(rest)) return true;
    if (name === 'awk' && trimmedAwk(rest) && rawAwkProgramOk(next.text)) return true;
    if ((name === 'head' || name === 'tail') && lineOnlyHeadTail(rest)) continue;
    return false;
  }
  return false;
}
// A key word inside a longer literal phrase ('Token 紀律'): the line must carry the extra word too,
// so a bare key-name search over a directory stays denied while a chapter/term search passes.
function phraseBeyondKey(pattern) {
  return /[一-鿿]/u.test(pattern) || /[\p{L}\p{N}][^\n\r]*[ \t][\p{L}\p{N}]/u.test(pattern);
}
// Every top-level alternation branch must be a literal phrase in its own right, key name or not:
// 'TOKEN|Token 紀律' matches on the bare first branch, 'Token 紀律|.*' lets .* print arbitrary
// lines, and 'TOKEN( 紀律)?' matches a bare key, so a phrase on one branch proves nothing for
// the others. Any regex metacharacter makes a branch non-literal and disqualifies it.
function phraseBranchesOk(pattern) {
  const branches = [''];
  let plain = 0; let escaped = 0;
  for (const part of pattern.match(PATTERN_PART_RE) || []) {
    if (part === '(' || part === '(?:') plain += 1;
    else if (part === ')') plain = Math.max(0, plain - 1);
    else if (part === '\\(') escaped += 1;
    else if (part === '\\)') escaped = Math.max(0, escaped - 1);
    else if (part === '|' || part === '\\|') branches.push('');
    else branches[branches.length - 1] += part;
  }
  return branches.every((b) => b.length > 0 && !/[.*+?()[\]{}^$\\\n\r`]/.test(b) && phraseBeyondKey(b));
}
// A phrase match proves nothing about the range searched, so the early return needs the
// range itself to be source-only: non-recursive over proven source files (unknown kind
// accepted, as in isSourceFile with mustExist=false), or a recursive walk limited by
// --include/-g/-t to source and reading source. Unrestricted recursive operands fall
// through to the grepReadsSource check below.
function phraseScopeSafe(scope, kind) {
  if (!scope.files.length) return false;
  if (!scope.recursive) return scope.files.every((f) => isSourcePath(f) && (kind(f) === 'file' || kind(f) === 'tracked' || kind(f) === null));
  return scope.scopes.length > 0 && scope.scopes.every(Boolean) && grepReadsSource(scope, kind);
}
// The key-name search may run: it prints source lines or names, not values. ctx.feed() describes the piped input.
function searchIsSafe(name, args, ctx) {
  const scope = grepScope(name, args, !!ctx.git);
  const feed = ctx.feed ? ctx.feed() : 'none';
  const rewrittenHit = (ctx.rewritten && ctx.rewritten());
  const namedHit = (ctx.named && ctx.named());
  // grep -v on a pipe prints a subset of what arrives; the stage that produces it is judged on its own.
  if (scope && scope.invert && !scope.only && !scope.unread && !scope.recursive && !scope.files.length && !ctx.git
    && feed !== 'none' && feed !== 'xargs' && !rewrittenHit && !namedHit) return true;
  // Cut to file:line downstream: the content never reaches the transcript, whatever the pattern or input.
  // Only a grep over named operands whose output is PROVEN file:line can be field-cut safely:
  // -n (line) together with a recursive walk or -H (filename). rg prints line numbers only on a
  // TTY, so in a pipeline it needs -n too, and only prefixes a filename for -H or multiple
  // operands, so a single-file rg search prints `line:content` and its second field is the
  // content itself. git grep prints neither by default, a recursive walk without -n prints
  // `file:content`, a bare -n on one file prints `line:content`, and -h/--no-filename drops
  // the filename, so in all those cases the second field is the content itself. -Z/-0 null
  // output replaces the colon layout entirely, and -z null-data lets a match span newlines.
  // Context lines (-A/-B/-C) use different separators and pass through cut unchanged.
  // A recursive walk over a single regular file still prints no filename, so -r alone only
  // proves file:line when the lone operand is a directory (or its kind is unknown and its
  // name has no extension, the directory shape).
  const walkProvesFn = !!scope && scope.files.length > 1 || !!scope && scope.files.every((f) => {
    const k = (ctx.kind || unknownKind)(f);
    return k === 'dir' || (k === null && !/\.[A-Za-z]\w*$/.test(path.posix.basename(f)));
  });
  if (ctx.trimmed && scope && !scope.only && !scope.unread && !scope.context && !scope.noFn && !scope.noLine && !scope.nullOut && !scope.nullData && scope.files.length
    && scope.files.every((f) => !/[$`*?[\]<>\n]/.test(f)) && !scope.files.some(namesSecret) && !(ctx.rewritten && ctx.rewritten()) && feed !== 'xargs'
    && (name === 'rg' ? (scope.line && (scope.fn || scope.files.length > 1)) : (scope.line && (scope.fn || (scope.recursive && walkProvesFn))))) return true;
  if (!scope || scope.only || scope.unread || rewrittenHit
    || namedHit || feed === 'xargs' || (!scope.fixed && scope.patterns.some(seeksValue))) return false;
  if (ctx.git) return !scope.files.some(namesSecret); // tracked files only: --no-index / --untracked are unknown options
  if ((feed === 'none' || feed === 'clean') && !scope.invert && !scope.context && !scope.nullData && scope.patterns.some((p) => SECRET_GREP_NAME.test(p))
    && scope.patterns.every((p) => phraseBranchesOk(p)) && phraseScopeSafe(scope, ctx.kind || unknownKind)) return true;
  if (!scope.files.length && feed !== 'none' && (name === 'rg' || !scope.recursive)) return feed === 'clean';
  return grepReadsSource(scope, ctx.kind || unknownKind) || walksCodeForSplitWord(scope);
}
// `grep -r 'key"s"' src`: one literal pattern that holds no key name, and the walk is over a code directory.
function walksCodeForSplitWord(scope) {
  return scope.recursive && scope.scopes.every(Boolean) && scope.files.length > 0 && scope.patterns.length === 1
    && (scope.fixed ? /^[^\n]+$/ : /^[^\\.*+?[\](){}|^$\n]+$/).test(scope.patterns[0])
    && scope.files.every((f) => /^[^`<>(){}\n]+$/.test(f) && CODE_DIRS.has(path.posix.basename(f)))
    && !scope.patterns.some((p) => SECRET_GREP_NAME.test(p.replace(SPLIT_WORD_RE, '')));
}
// guardmsg4b: the denied search is a RECURSIVE walk of the WHOLE current directory — no
// --include/-g/-t source limit, and every operand is the cwd (or rg, which walks the cwd
// when given none). A subdirectory, a named file, a pipe or a git walk is not this case.
function keyNameRootWalk(name, args, ctx) {
  const scope = grepScope(name, args, !!ctx.git);
  if (!scope || !scope.recursive || scope.scopes.length) return false;
  if (scope.files.some(namesSecret)) return false;
  return scope.files.length ? scope.files.every((f) => f === '.' || f === './') : name === 'rg';
}
const DATA_PATH_RE = /\.(?:json[lc5]?|ya?ml|toml|ini|conf|cfg|cnf|envrc|\w*rc|txt|log|xml|properties|plist|tfvars|php|bak|orig)~?$|\.\w+~$/i;
// `git ls-remote <remote>` prints `<sha>\t<refname>` lines: names, not values. The exception is narrow —
// the remote is one literal simple name (alphanumerics, . _ -, not starting with -: a URL, path, variable or
// substitution can carry or print a credential), git global options are limited to -C <literal path>, and
// ls-remote's own flags to the read-only ones that still list refs. Anything else returns to the ordinary judge.
function lsRemoteStage(args) {
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i += 1) {
    if (args[i] === '-C') { if (!/^[A-Za-z0-9._/-]+$/.test(args[i += 1] || '')) return null; continue; }
    return null; // -c …, --exec-path, --upload-pack, --get-url: judged as before
  }
  if (args[i] !== 'ls-remote') return null;
  for (i += 1; i < args.length && args[i].startsWith('-'); i += 1)
    if (!/^(?:--heads|-h|--tags|-t|--refs|-q|--quiet|--exit-code|--symref|--sort=[A-Za-z0-9._:*-]+)$/.test(args[i])) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(args[i] || '')) return null; // the remote name
  for (i += 1; i < args.length; i += 1) {
    const redirect = REDIR_RE.exec(args[i]);
    if (redirect) { if (args[i] !== '2>&1' && args[i] !== '2>/dev/null') return null; continue; }
    if (!/^[A-Za-z0-9.*_/-]+$/.test(args[i])) return null; // refname patterns
  }
  return 'source';
}
// git output that carries names, messages or tracked source; a named data or credential file is not that.
function gitStage(args, kind = unknownKind) {
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i += 1) {
    if (args[i] === '-c') { if (!/^(?:color\.|core\.quotepath)/i.test(args[i += 1] || '')) return null; }
    else if (['-C', '--git-dir', '--work-tree'].includes(args[i])) i += 1;
    else if (!/^(?:-P|--no-pager|--git-dir=.*|--work-tree=.*)$/.test(args[i])) return null;
  }
  if (args[i] === 'ls-remote') return lsRemoteStage(args); // the narrower global-option rules re-apply
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (rest.some((a) => /^--(?:format|pretty)/.test(a) && a.includes('$'))) return null; // prints the variable
  if (['ls-files', 'ls-tree', 'status', 'branch', 'tag', 'rev-list'].includes(sub)) return 'source';
  if (sub === 'grep') {
    const scope = grepScope('git', rest, true);
    return scope && !scope.files.some(namesSecret) ? 'source' : null;
  }
  if (!['log', 'diff', 'show', 'diff-tree', 'cat-file'].includes(sub)) return null;
  let paths = false;
  let blobs = 0;
  for (let k = 0; k < rest.length; k += 1) {
    const a = rest[k];
    const redirect = REDIR_RE.exec(a);
    if (redirect) { if (!redirect[1]) k += 1; continue; }
    if (a === '--') { paths = true; continue; }
    if (!paths && a.startsWith('-')) {
      if (a === '--no-index' || /^-L/.test(a)) return null;
      continue;
    }
    const blob = /^[^:]*:([\s\S]+)$/.exec(a);
    if (blob) { if (!isSourcePath(blob[1]) && !(kind.ownWrites && !kind.ownWrites() && codeShape(blob[1]))) return null; blobs += 1; continue; }
    if (namesSecret(a) || DATA_PATH_RE.test(a)) return null;
    if (paths && !isSourcePath(a) && path.posix.basename(a).includes('.') && !/^\.{1,2}\/?$/.test(a)) return null;
  }
  return sub !== 'cat-file' || blobs ? 'source' : null;
}
// One stage in front of a grep: 'source' (its own output is names or source), 'filter' (passes stdin on), null (unknown).
function pipeStage(segText, kind = unknownKind) {
  if (/\$\(|`/.test(segText.replace(/'[^']*'/g, ''))) return null; // words computed by another command
  if (/\b(?:xargs|parallel)\b/.test(segText)) return null;
  if (/^\s*(?!LC_|LANG=|TZ=)[A-Za-z_]\w*=|\bGIT_\w+=/.test(segText)) return null; // GIT_EXTERNAL_DIFF=… changes what runs
  const { head, rest } = commandPosition(segText, { retain: SECRET_RETAIN, decode: true });
  const name = path.posix.basename(head || '');
  if (/\//.test(head || '') && !/^(?:\/usr(?:\/local)?)?\/bin\/[^/]+$/.test(head)) return null; // some other program of that name
  if (name === 'ls') return 'source';
  if (name === 'find') return rest.some((a, k) => /^-(?:exec|ok)/.test(a) || (/^-printf$/.test(a) && (rest[k + 1] || '').includes('$'))) ? null : 'source';
  if (name === 'git') return gitStage(rest, kind);
  // cut/sort/wc on piped stdin reorder, cut or count the lines they receive and print nothing else. Closed form:
  // every word must be exactly one of the listed options (its value glued on, or a following word) or one of the
  // two stderr sinks. A file operand, `--`, any unlisted option (sort -o / --out=, wc --files0-from, cut
  // --output-delimiter=, …) or any other redirection reads or writes other data: judged.
  if (['cut', 'sort', 'wc'].includes(name)) {
    const FIELDS = /^[0-9,-]+$/; // cut -f/-c/-b: a list of fields/characters/bytes
    const KEY = /^[0-9.,bdfghinrMRV]+$/; // sort -k: a key spec
    const SEP = /^[-\/:,.=_ \t]$/; // cut -d / sort -t: exactly one delimiter character
    // true: the word is a complete option. a RegExp: the option takes a following word that must match it.
    // null: an unlisted option.
    const opt = (a) => {
      if (name === 'cut') {
        if (a === '-s' || /^-[fcb][0-9,-]+$/.test(a) || /^-d[-\/:,.=_ \t]$/.test(a)) return true; // value glued on
        if (/^-[fcb]$/.test(a)) return FIELDS; // value follows
        if (a === '-d') return SEP;
        return null;
      }
      if (name === 'sort') {
        if (/^-[bdfghiMnRruVzcCm]+$/.test(a) || /^--(?:reverse|unique|numeric-sort|version-sort|stable)$/.test(a)) return true;
        if (/^-k[0-9.,bdfghinrMRV]+$/.test(a) || /^-t[-\/:,.=_ \t]$/.test(a)) return true; // value glued on
        if (a === '-k') return KEY;
        if (a === '-t') return SEP;
        return null;
      }
      if (/^-[clmwL]+$/.test(a) || a === '--lines' || a === '--words' || a === '--bytes' || a === '--chars') return true;
      return null;
    };
    for (let i = 0; i < rest.length; i += 1) {
      const a = rest[i];
      if (a === '2>&1' || a === '2>/dev/null') continue;
      if (REDIR_RE.test(a) || !a.startsWith('-')) return null; // any other redirection, or a file operand
      const v = opt(a);
      if (v === null) return null;
      if (v !== true) { i += 1; const n = rest[i]; if (n === undefined || !v.test(n)) return null; } // the value follows
    }
    return 'filter';
  }
  if (SECRET_GREP.has(name)) {
    const scope = grepScope(name, rest);
    if (!scope) return null;
    if (scope.names) return 'source';
    if (!scope.files.length && (name === 'rg' || !scope.recursive)) return 'filter';
    return grepReadsSource(scope, kind) ? 'source' : null;
  }
  if (!['cat', 'head', 'tail', 'sed', 'awk'].includes(name)) return null;
  const files = [];
  const words = [];
  let quiet = false;
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    const redirect = REDIR_RE.exec(a);
    if (redirect) {
      const target = redirect[1] || rest[i += 1] || '';
      if (/^(?:\d+)?</.test(a)) files.push(target);
      continue;
    }
    if (!a.startsWith('-')) { words.push(a); continue; }
    if (name === 'cat' ? /^-[AbeEnstTv]+$/.test(a) : name === 'sed' ? /^-[nEr]+$/.test(a) : name !== 'awk' && /^-(?:[qv]|\d+|[nc][+-]?\d+)$/.test(a)) {
      if (name === 'sed' && a.includes('n')) quiet = true;
      continue;
    }
    if (name === 'awk' ? /^-[Fv]/.test(a) : /^(?:head|tail)$/.test(name) && /^-[nc]$/.test(a)) { if (a.length === 2) i += 1; continue; }
    return null;
  }
  if (name === 'sed' && !files.length && words.length === 1
    && rest.every((a) => !a.startsWith('-') || a === '-E' || a === '-r')
    && rest.every((a) => !REDIR_RE.test(a) || a === '2>&1' || a === '2>/dev/null')
    && /^s([^A-Za-z0-9\s\\])(?:\\.|(?!\1)[^\\\n])*\1(?:\\.|(?!\1)[^\\\n])*\1[gIip0-9]*$/.test(words[0])
    && tokens(segText).every((t) => !wordExpands(t.raw))) return 'filter';
  if (name === 'sed') { // print, delete, quit and line-number commands only: r, e and s///e reach other data
    const addr = '(?:\\d+|\\$|/(?:[^/\\\\]|\\\\.)*/)';
    if (!quiet || !new RegExp(`^(?:${addr}(?:,[+~]?${addr})?!?[pqd=][;\\s]*)+$`).test(words.shift() || '')) return null;
  }
  if (name === 'awk') { // a program can read the environment, other files and commands; the shell can put a value into it
    if (/ENVIRON|PROCINFO|SYMTAB|FUNCTAB|ARGV|getline|system|@|print[^;}\n]*\|/.test(words.shift() || 'system')) return null;
    const raw = rest.length ? tokens(segText).slice(-rest.length).map((t) => t.raw) : [];
    if (raw.some((w) => wordExpands(w) && !words.includes(dequote(w))) || words.some((w) => /^\w+=/.test(w))) return null;
  }
  files.push(...words);
  if (!files.length) return 'filter';
  return files.every((f) => isSourceFile(f, kind)) ? 'source' : null;
}
// What reaches the stdin of segs[i]: 'none' (not a pipe target), 'clean', 'dirty', or 'xargs' (operands come from elsewhere).
function pipeFeed(segs, i, kind) {
  if (/\b(?:xargs|parallel)\b/.test(segs[i].text)) return 'xargs';
  const redefined = segs.some((s) => /^\s*(?:function\s|alias\s|[\w-]+\s*\(\))/.test(s.text)); // ls(){ …; } is not ls
  const script = (s) => String(s.lvl).split(':')[0];
  let first = null;
  for (let k = i, steps = 0; ; steps += 1) {
    let p = k - 1;
    while (p >= 0 && script(segs[p]) !== script(segs[k])) p -= 1; // bodies of $(…) and bash -c are judged on their own
    if (p < 0 || !segs[p].pipe || !segs[k].pipe || segs[k].cond || segs[p].list !== segs[k].list) break;
    first = segs[p].lvl === segs[k].lvl && steps < CLOSER_SCAN_MAX && !redefined ? pipeStage(segs[p].text, kind) : null;
    if (!first) return 'dirty';
    k = p;
  }
  return first === null ? 'none' : first === 'source' ? 'clean' : 'dirty';
}
// Does a short-option cluster ask for names or counts only? Letters behind an option that takes a value belong to the value;
// rg -L follows links and rg -r replaces text, both still print the lines.
function namesOnlyCluster(name, cluster) {
  const rg = name === 'rg';
  for (const ch of cluster) {
    if ((rg ? 'mABCgtTdMjrEef' : 'mABCdDef').includes(ch) || !/[A-Za-z]/.test(ch)) return false;
    if ((rg ? 'lcq' : 'lLcq').includes(ch)) return true;
  }
  return false;
}
// Working directory of segs[i] after the literal `cd`s in front of it, or null when it is not certain.
function segmentCwd(segs, i, base) {
  let cwd = base;
  for (const s of segs.slice(0, i)) {
    const verb = commandPosition(s.text, { decode: true }).head;
    if (!/^(?:cd|pushd|popd|eval|source|\.)$/.test(verb || '')) continue;
    if (!/^(?:cd|pushd)\s/.test(s.text) || s.lvl !== segs[i].lvl || s.pipe || s.bg || s.or || segs[i].or
      || (s.cond && s.list !== segs[i].list)) return null;
    cwd = cwd && stepCd(s, cwd, os.homedir());
  }
  return cwd;
}
function operandKind(segs, i, base) {
  let cwd;
  const kind = (word) => {
    if (/[$`*?[{~]/.test(word)) return null;
    if (cwd === undefined) cwd = segmentCwd(segs, i, base);
    if (!path.isAbsolute(word) && !cwd) return null;
    try {
      const abs = path.resolve(cwd || '/', word);
      const real = fs.realpathSync(abs);
      if (fs.statSync(abs).isDirectory()) return 'dir';
      if (isSourcePath(path.basename(real))) return 'file';
      return !readsOwnOutput(segs, /\.(?:json|php)$/i) && trackedCode(real) ? 'tracked' : 'other';
    } catch { return null; }
  };
  kind.ownWrites = () => readsOwnOutput(segs, /\.(?:json|php)$/i);
  return kind;
}
// Does this call itself fill a file that another of its commands then reads (`my-tool > a.md; grep … a.md`, `cp x a.md`)?
const COPY_CMDS = new Set(['cp', 'mv', 'ln', 'tee', 'dd', 'install', 'rsync', 'scp', 'curl', 'wget']);
function readsOwnOutput(segs, re = SOURCE_EXT_RE) {
  const norm = (w) => path.posix.basename(w.replace(/^of=/, '')); // a cd in between changes the path, not the name
  const written = [];
  const read = segs.map((s) => {
    const words = tokens(s.text).map((t) => ({ op: commandRedirect(t.masked), w: dequote(t.raw) }));
    const copies = COPY_CMDS.has(path.posix.basename(commandPosition(s.text, { decode: true }).head || ''));
    return words.map(({ op, w }, k) => {
      const redirect = op && /^(?:\d+|&)?>/.test(w);
      const target = redirect ? (op.target ? (words[k + 1] || { w: '' }).w : w.replace(/^[\d&]*>+[|&]?/, '')) : copies ? w : '';
      if (target && re.test(target)) written.push({ s, target: norm(target) });
      return norm(w.replace(/^[\d&]*<+/, ''));
    });
  });
  return written.some(({ s, target }) => segs.some((o, k) => o !== s && read[k].includes(target)));
}
// Does any command of this call name a credential file (operand, redirection, download source, inline program text)?
// Search patterns and the directory of a cd are not files. The -c body and $(…) are segments of their own.
// Substrings every secretPath() trigger carries (credential/secret names, key/token
// suffixes, .env, auth.json, .netrc, .pgpass, my.cnf, config_main.php, dbdef.h,
// *.service.d/, id_*). A command with none of them cannot name a credential file,
// so namesCredentialFile() skips its segment parse entirely.
const CREDENTIAL_SUBSTRING_RE = /\.env|credentials?|secrets?|password|passwd|token|auth\.json|\.netrc|\.pgpass|my\.cnf|config_main\.php|dbdef\.h|\.service\.d|id_[A-Za-z0-9_-]|\.(?:pem|key|token)\b/i;
function namesCredentialFile(cmd) {
  const raw = typeof cmd === 'string' ? cmd : '';
  if (!CREDENTIAL_SUBSTRING_RE.test(raw)) return false;
  const parse = (t) => expandSegments(rewriteProcSubst(executableText(t)));
  const top = parse(raw);
  const segs = [...top, ...runHeredocBodies(raw, top).flatMap(parse)];
  return segs.some((seg) => {
    const { head, rest } = commandPosition(seg.text, { decode: true });
    const name = path.posix.basename(head || '');
    if (/^(?:cd|pushd)$/.test(name) && rest.length === 1) return false;
    const body = SHELL_C_RE.exec(seg.text);
    const words = tokens(body ? seg.text.slice(body[0].length) : seg.text).map((t) => dequote(t.raw));
    const at = name === 'git' ? rest.indexOf('grep') : -1;
    const scope = at >= 0 ? grepScope('git', rest.slice(at + 1), true) : SECRET_GREP.has(name) ? grepScope(name, rest) : null;
    const patterns = scope ? scope.patterns : [];
    const isPattern = (w) => patterns.some((p) => w === p || (w.startsWith('-') && p && w.endsWith(p)));
    return [...words.filter((w) => !isPattern(w)), ...(scope ? scope.files : [])]
      .some((w) => [w, ...w.split(/[\s'"`(),;=@:|&<>{}[\]?#]+/)].some((part) => part && namesSecret(part)));
  });
}
function secretWords(head, args, depth, sanitized = false, ctx = {}) {
  if (depth > MAX_EXPAND_DEPTH || !head) return false;
  const name = path.posix.basename(head);
  if (name === 'env') {
    args = args.filter((a, i) => !REDIR_RE.test(a) && !(i > 0 && REDIR_RE.test(args[i - 1]) && REDIR_RE.exec(args[i - 1])[1] === ''));
    let i = 0;
    let options = true;
    for (; i < args.length; i += 1) {
      const a = args[i];
      if (options && a === '--') { options = false; continue; }
      if (options && ['--help', '--version'].includes(a)) return false;
      if (options && ['-u', '--unset', '-C', '--chdir'].includes(a)) { i += 1; continue; }
      if (options && (a === '-S' || a === '--split-string')) {
        return secretWords('env', [...tokens(args[i + 1] || '').map((t) => dequote(t.raw)), ...args.slice(i + 2)], depth + 1, sanitized, ctx);
      }
      if ((options && a.startsWith('-')) || /^[A-Za-z_]\w*=/.test(a)) continue;
      break;
    }
    const moved = args.slice(0, i).some((a) => /^(?:-C|--chdir)/.test(a));
    return i >= args.length || secretInvocation(args.slice(i), depth + 1, sanitized, moved ? { ...ctx, kind: undefined } : ctx);
  }
  if (['bash', 'sh', 'zsh', 'dash'].includes(name)) {
    const i = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    return i >= 0 && secretText(args[i + 1] || '', depth + 1, null, ctx.named) !== -1;
  }
  const operands = args.filter((a) => !REDIR_RE.test(a));
  if (name === 'printenv') return !args.some((a) => a === '--help' || a === '--version');
  if (name === 'set') return operands.length === 0;
  if (name === 'export') return args.some((a) => /^-[a-zA-Z]*p/.test(a));
  if (name === 'git') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      if (['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i])) i += 1;
      i += 1;
    }
    if (args[i] === 'grep') return secretWords('grep', args.slice(i + 1), depth + 1, sanitized, { ...ctx, git: true });
    // 版本物件與工作樹的檔案同源：git show/cat-file 印出 <版本>:<路徑> 的內文，
    // 路徑是憑證類檔案就是一次秘密輸出，與 cat 同判。metadata 類（--stat、無 rev:path）照舊放行。
    if (args[i] === 'show' || args[i] === 'cat-file') {
      return args.slice(i + 1).some((a) => {
        if (!a || a.startsWith('-')) return false;
        const m = /^[^:]*:(?:\d:)?(.+)$/.exec(a); // rev:path, :path and :0:path
        return !!m && secretPath(m[1]);
      });
    }
    return false;
  }
  if (SECRET_READERS.has(name)) {
    // Without -n sed prints the whole file; only an in-place edit prints nothing.
    if (name === 'sed' && args.some((a) => /^(?:-[Ersuz]*i|--in-place)/.test(a))
      && !args.some((a) => /^-[a-zA-Z]*n/.test(a) || a === '--quiet' || a === '--silent')) return false;
    const files = [];
    const searchPatterns = [];
    let options = true;
    let pattern = !SECRET_GREP.has(name) && !['sed', 'awk'].includes(name);
    let safeOutput = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      const redirect = REDIR_RE.exec(a);
      if (redirect) {
        const target = redirect[1] || args[++i] || '';
        if (/^(?:\d+)?</.test(a)) files.push(target);
        continue;
      }
      if (options && a === '--') { options = false; continue; }
      if (options && a.startsWith('-') && !REDIR_RE.test(a)) {
        // awk/sed value options are not the program and not a filename. Leaving them unconsumed
        // shifted the program into the file list (`awk -v x=1 '/.env/' readme`).
        if ((name === 'awk' || name === 'sed') && ['-v', '-F', '--assign', '--field-separator'].includes(a)) { i += 1; continue; }
        if ((name === 'awk' || name === 'sed') && /^(?:--(?:assign|field-separator)=)/.test(a)) continue;
        if ((name === 'sed' && a === '--expression') || (name === 'awk' && a === '--source')) { pattern = true; i += 1; continue; }
        if ((name === 'sed' || name === 'awk') && /^--(?:expression|source)=/.test(a)) { pattern = true; continue; }
        // 守門修正
        if (a.startsWith('--file=')) { pattern = true; files.push(a.slice(7)); continue; }
        // 守門修正
        if ((name === 'awk' || name === 'sed') && /^-[A-Za-z]/.test(a)) {
          const body = a.slice(1);
          const valueOpts = name === 'awk' ? 'Fvfe' : 'efl';
          for (let k = 0; k < body.length; k += 1) {
            const ch = body[k];
            if (!/[A-Za-z]/.test(ch)) break;
            if (!valueOpts.includes(ch)) continue;
            const inline = body.slice(k + 1);
            const value = inline !== '' ? inline : (args[++i] || '');
            if (ch === 'f') { pattern = true; files.push(value); }
            else if (ch === 'e') pattern = true;
            break;
          }
          continue;
        }
        // -e/-f consume the rest of a short-option cluster, or the next word.
        // Their operands are never output flags (e.g. -e '-q|TOKEN').
        const shortPattern = SECRET_GREP.has(name) && /^-([a-zA-Z]*?)([ef])(.*)$/.exec(a);
        if (shortPattern) {
          if (namesOnlyCluster(name, shortPattern[1])) safeOutput = true;
          const value = shortPattern[3] || args[++i] || '';
          (shortPattern[2] === 'e' ? searchPatterns : files).push(value);
          pattern = true;
          continue;
        }
        // A pattern supplied with -e/-f replaces the first positional pattern. Never treat its text as flags or a file.
        if (/^(?:-[ef]|--regexp|--file)$/.test(a)) {
          pattern = true;
          if (a === '-f' || a === '--file') files.push(args[i + 1] || '');
          else if (SECRET_GREP.has(name)) searchPatterns.push(args[i + 1] || '');
          i += 1; continue;
        }
        if (/^(?:-[ef].|--(?:regexp|file)=)/.test(a)) {
          pattern = true;
          if (SECRET_GREP.has(name) && a.startsWith('--regexp=')) searchPatterns.push(a.slice(9));
          continue;
        }
        if (SECRET_GREP.has(name) && ((/^-[a-zA-Z]/.test(a) && namesOnlyCluster(name, a.slice(1)))
          || /^--(?:files-with-matches|files-without-match|count(?:-matches)?|quiet|silent)$/.test(a)
          || (name === 'rg' && a === '--files'))) safeOutput = true;
        // rg's -t/-T take a type; grep's -T is a boolean tab-alignment flag.
        if (/^(?:-[mABC]|--(?:max-count|max-depth|after-context|before-context|context|glob|iglob|type|type-not|include|exclude|exclude-dir))$/.test(a)
          || (name === 'rg' && /^(?:-[gdtTM]|--max-columns)$/.test(a))) i += 1;
        continue;
      }
      if (!pattern) {
        pattern = true;
        if (SECRET_GREP.has(name)) searchPatterns.push(a);
        continue;
      }
      files.push(a);
    }
    const keyNameUnsafe = searchPatterns.some((p) => SECRET_GREP_NAME.test(p)) && !searchIsSafe(name, args, ctx);
    const deny = !safeOutput && !(sanitized && SECRET_GREP.has(name))
      && (files.some(secretPath) || keyNameUnsafe);
    // The extra sentence is for this denial only: a recursive key-name search over the whole current dir.
    if (deny && keyNameUnsafe && keyNameRootWalk(name, args, ctx)) secretKeyWalkDeny = true;
    return deny;
  }
  if (name === 'systemctl') {
    // Options may precede the verb. Their values are not verbs (e.g. --host cat status).
    const valueFlags = new Set(['-H', '--host', '-M', '--machine', '--root', '--image',
      '-t', '--type', '--state', '-n', '--lines', '-o', '--output',
      '--job-mode', '--kill-whom', '-s', '--signal', '--preset-mode']);
    let verb;
    const properties = [];
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      const redirect = REDIR_RE.exec(a);
      if (redirect) { if (!redirect[1]) i += 1; continue; }
      // -P is --value --property; property selection is legal on either side of the verb/unit.
      const property = ['-p', '-P', '--property'].includes(a) ? args[++i] || ''
        : a.startsWith('--property=') ? a.slice(11)
          : /^-[pP]./.test(a) ? a.slice(2).replace(/^=/, '') : null;
      if (property !== null) { properties.push(...property.split(',').filter(Boolean)); continue; }
      if (valueFlags.has(a)) { i += 1; continue; }
      if (a.startsWith('-')) continue;
      if (!verb) verb = a;
    }
    return verb === 'cat' || (verb === 'show'
      && (!properties.length || properties.some((p) => p === 'Environment' || p === 'EnvironmentFiles')));
  }
  if (name === 'docker' || name === 'docker-compose') {
    let i = 0;
    // Docker global options with an operand (all other global flags are unary or = forms).
    while (name === 'docker' && i < args.length && args[i].startsWith('-')) {
      if (['--context', '-c', '--host', '-H', '--config', '--log-level', '-l', '--tlscacert', '--tlscert', '--tlskey'].includes(args[i])) i += 1;
      i += 1;
    }
    let sub = args[i++];
    if (name === 'docker-compose' || sub === 'compose') {
      if (name === 'docker-compose') i -= 1;
      while (i < args.length && args[i].startsWith('-')) {
        if (['-f', '--file', '-p', '--project-name', '--project-directory', '--env-file', '--profile', '--parallel'].includes(args[i])) i += 1;
        i += 1;
      }
      return args[i] === 'config';
    }
    if (sub === 'container') sub = args[i++];
    if (sub === 'inspect') {
      const formats = [];
      for (; i < args.length; i += 1) {
        const a = args[i];
        if (a === '--format' || a === '-f') formats.push(args[++i] || '');
        else if (a.startsWith('--format=')) formats.push(a.slice(9));
        else if (a.startsWith('-f')) formats.push(a.slice(2).replace(/^=/, ''));
      }
      // Env and the whole Config/root expose values; scalar fields such as Config.Image stay useful.
      return !formats.length || formats.some((f) => /\.Config\s*(?:\.Env\b|[|})]|$)|\bindex\s+\.Config\s+["']Env["']|\bindex\s+\.\s+["']Config["']|\{\{\s*(?:json\s+)?\.\s*\}\}/.test(f));
    }
    if (sub === 'exec') {
      while (i < args.length && args[i].startsWith('-')) {
        if (['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys'].includes(args[i])) i += 1;
        i += 1;
      }
      i += 1; // container
      return secretInvocation(args.slice(i), depth + 1, false, { named: ctx.named });
    }
  }
  if (name === 'kubectl') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      if (!args[i].includes('=') && !['--as-current-user', '--insecure-skip-tls-verify', '--disable-compression'].includes(args[i])) i += 1;
      i += 1;
    }
    const verb = args[i++];
    while (i < args.length && args[i].startsWith('-')) {
      if (['-n', '--namespace', '--context', '--kubeconfig', '-o', '--output'].includes(args[i])) i += 1;
      i += 1;
    }
    if (!/^secrets?(?:\/|$)/.test(args[i] || '')) return false;
    if (verb === 'describe') return true;
    return verb === 'get' && args.some((a, n, rest) => {
      const output = a === '-o' || a === '--output' ? rest[n + 1]
        : /^(?:--output=|-o.)/.test(a) ? a.replace(/^(?:--output=|-o=?)/, '') : '';
      return /^(?:yaml|json|jsonpath(?:-as-json)?|go-template(?:-file)?)(?:=|$)/.test(output || '');
    });
  }
  return false;
}
function secretInvocation(words, depth, sanitized = false, ctx = {}) {
  const pos = commandPosition('', { words, retain: SECRET_RETAIN, decode: true });
  return secretWords(pos.head, pos.rest, depth, sanitized, ctx);
}
// 守門修正
function stageRedirects(segText) {
  const masked = maskQuotes(String(segText || ''));
  if (/<\(|>\(/.test(masked)) return ['procsub'];
  const toks = tokens(masked).map((t) => t.masked);
  const redirRe = /^(?:&>>|&>|(?:\d+|&)?(?:<<<|<<-|<<|>>|>\||>&|<&|<>|>|<))/;
  const found = [];
  for (let i = 0; i < toks.length; i += 1) {
    const m = /^(?:&>>|&>|(?:\d+|&)?(?:<<<|<<-|<<|>>|>\||>&|<&|<>|>|<))(.*)$/.exec(toks[i]);
    if (!m) continue;
    let spec = toks[i];
    if (m[1] === '' && i + 1 < toks.length && !redirRe.test(toks[i + 1])) spec += toks[++i];
    found.push(spec);
  }
  return found;
}
function stderrCovered(segText, pipeErr) {
  const redirs = stageRedirects(segText);
  if (pipeErr) return redirs.length === 0;
  return redirs.length === 1 && (redirs[0] === '2>&1' || redirs[0] === '2>/dev/null');
}
let repoRootCache;
function repoRoot() {
  if (repoRootCache !== undefined) return repoRootCache;
  try {
    const { execFileSync } = require('child_process');
    repoRootCache = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 500,
    }).trim() || null;
  } catch { repoRootCache = null; }
  return repoRootCache;
}
const maskTrustCache = new Map();
// scripts/mask-secrets.py or this repo's scripts/lib/mask-secrets.js, tracked and byte-identical to HEAD.
function repoMaskTrusted(head, baseDir) {
  const base = path.posix.basename(String(head || ''));
  if (base !== 'mask-secrets.py' && base !== 'mask-secrets.js') return false;
  const cacheKey = `${baseDir || ''}\0${head}`;
  if (maskTrustCache.has(cacheKey)) return maskTrustCache.get(cacheKey);
  let ok = false;
  try {
    const { execFileSync } = require('child_process');
    const top = repoRoot();
    if (top) {
      const abs = path.resolve(baseDir || process.cwd(), head);
      const realTop = fs.realpathSync(top);
      const real = fs.realpathSync(abs);
      const rel = path.relative(realTop, real);
      if ((rel === 'scripts/mask-secrets.py' || rel === 'scripts/lib/mask-secrets.js')
        && real.startsWith(realTop + path.sep)) {
        execFileSync('git', ['ls-files', '--error-unmatch', '--', rel], {
          cwd: realTop, stdio: 'ignore', timeout: 500,
        });
        const committed = execFileSync('git', ['show', `HEAD:${rel}`], { cwd: realTop, timeout: 500 });
        ok = committed.equals(fs.readFileSync(real));
      }
    }
  } catch { ok = false; }
  maskTrustCache.set(cacheKey, ok);
  return ok;
}
// 守門修正
function relativeMaskBlocked(segs, sinkIndex, hookCwd) {
  if (typeof hookCwd !== 'string' || !hookCwd) return true;
  if (path.resolve(hookCwd) !== path.resolve(process.cwd())) return true;
  if (segs.length !== 2 || sinkIndex !== 1 || segs.slice(0, 2).some((s) => !s || s.sub || !String(s.lvl).endsWith(':0'))) return true;
  const first = segs[1].text.split(/\s+/)[0];
  return !first.includes('/') || commandPosition(segs[1].text, { decode: true }).head !== first;
}
// 0-based index among top-level (sourceDepth 0) segments only: a hit inside $(…) or bash -c
// is reported at the segment the caller actually wrote.
function topIndex(segs, i) {
  let n = -1;
  for (let k = 0; k <= i; k += 1) if (!segs[k].sourceDepth) n += 1;
  return n;
}
function secretText(cmd, depth = 0, hookCwd = null, named = () => namesCredentialFile(cmd)) {
  if (depth > MAX_EXPAND_DEPTH) return -1;
  const exec = executableText(typeof cmd === 'string' ? cmd : '');
  const text = stripArrayAssigns(stripArithmetic(rewriteProcSubst(exec)));
  const segs = expandSegments(text);
  const picked = PICK_HINT_RE.test(text) ? pickedReads(joinedSegments(text, segs)).hits : null;
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    const pos = commandPosition(seg.text, { retain: SECRET_RETAIN, decode: true });
    const next = segs[i + 1];
    // Only an immediate pipe into a sanitizer exempts grep. A name elsewhere
    // in a list/conditional or after tee cannot prevent earlier value output.
    const sink = next && seg.pipe && next.pipe && !next.cond && next.lvl === seg.lvl && next.list === seg.list
      ? commandPosition(next.text, { decode: true }).head : null;
    const sanitized = !!sink && /^(?:mask-secrets|safe-inspect)(?:\.js)?$/.test(path.posix.basename(sink));
    // A tracked, unmodified repo masker that receives this stage's stdout directly, with stderr
    // merged or discarded, masks the whole command — not only grep. tee / a split stays denied.
    const maskBase = hookCwd ? path.resolve(hookCwd) : process.cwd();
    const sinkTrusted = sink && (path.isAbsolute(sink)
      ? repoMaskTrusted(sink, maskBase)
      : !relativeMaskBlocked(segs, i + 1, hookCwd) && repoMaskTrusted(sink, maskBase));
    const fullyMasked = !!(sinkTrusted && stderrCovered(seg.text, seg.pipeErr));
    if (fullyMasked) continue;
    if (repoMaskTrusted(pos.head, maskBase)) continue;
    if (picked && picked.has(i)) return topIndex(segs, i);
    const kind = operandKind(segs, i, depth === 0 ? maskBase : null);
    if (secretWords(pos.head, pos.rest, depth, sanitized, { named, kind, trimmed: downstreamTrimmed(segs, i), feed: () => pipeFeed(segs, i, kind), rewritten: () => readsOwnOutput(segs) })) return topIndex(segs, i);
  }
  return -1;
}
const RM_SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash']);
// ---- Files picked by a credential-like NAME, then printed: `git ls-files | grep key | xargs cat`, a loop over that list, find -exec ----
// The list alone is harmless. The word that receives a picked name is replaced by PICKED, a path every reader rule already
// treats as a credential file, and the ordinary judge (secretWords) decides whether that command prints it.
const PICKED = '/picked/.env';
const PICK_HINT_RE = /\b(?:xargs|parallel|read|mapfile|readarray)\b|-(?:exec|ok)|\$\(|`|\/picked\/\.env/;
// The word stands alone: behind a non-letter or a usual compound (clientSecret, api_key), and not glued to more of a longer word.
// secret_config still counts; token_count and key_map are ordinary code names.
const pickWord = (words) => new RegExp('(?:^|[^a-z]|api|app|private|ssh|access|auth|refresh|bearer|deploy|sign|signing|master|session|client|host|service|user)'
  + `(?:(?:${words})(?=$|[^a-z0-9_/-])|(?:secret|credential)s?[_-])|(?:^|[^a-z])(?:secret|credential)s?/`, 'i');
const PICK_WORD_RE = pickWord('(?:key|secret|token|credential)s?|pem|env|creds?|passwd|passwords?|p12|pfx|jks|netrc|pgpass|id_(?:rsa|dsa|ecdsa|ed25519)');
const PICK_STEM_RE = pickWord('(?:secret|credential)s?');
// Name, and the same name with the credential word reversed: a pattern that takes both does not pick by that word.
const PICK_SAMPLES = [['.', 'env', ''], ['server.', 'key', ''], ['api_', 'key', '.txt'], ['', 'keys', '.json'], ['', 'secret', ''], ['', 'secrets', '.json'],
  ['', 'token', ''], ['', 'tokens', '.json'], ['auth-', 'token', '.txt'], ['server.', 'pem', ''], ['', 'credentials', ''], ['', 'id_rsa', '']];
// "Source only" holds when the extension is the END of the name: a glob and find -regex match the whole name, any other regex
// needs its own $ (server.key.ts.env also contains .ts).
const sourceEnd = (end) => new RegExp(`(?:^|[^\\\\])\\\\\\.(?:${SOURCE_EXT}|\\(${SOURCE_EXT}(?:\\|${SOURCE_EXT})*\\))${end}$`, 'i');
const SOURCE_END_RE = { glob: sourceEnd(''), path: sourceEnd('\\$?'), regex: sourceEnd('\\$') };
// A pattern from the command is run against the samples only when it cannot backtrack for long: no quantified group, no {n,m},
// no back reference, and few quantifiers and alternatives. Any other pattern is judged by its literal text alone.
function cheapPattern(src) {
  const bare = src.replace(/\\[1-9k]/g, '{').replace(/\\[\s\S]/g, '_').replace(/\(\?:/g, '(');
  return src.length <= 256 && !/[{]|\)[*+?]/.test(bare) && (bare.match(/[*+?|]/g) || []).length <= 5;
}
// Judge one name filter: { picks, stem, source }. source: it keeps program source and documents only. stem: it picks by the
// word secret or credential, which stays a credential file even with a source extension (secrets.py).
function namePick(regex, kind = 'regex') { // kind: 'regex', 'glob' (already turned into a regex) or 'path' (find -regex)
  const re = (src) => { try { return new RegExp(src, 'i'); } catch { return null; } };
  const r = cheapPattern(regex) ? re(kind === 'glob' ? `^(?:${regex})$` : regex) : null;
  const literal = regex.replace(/\\[A-Za-z<>]/g, ' ').replace(/\\/g, '');
  const picks = PICK_WORD_RE.test(literal) || !!r && PICK_SAMPLES.some(([a, w, b]) => {
    const m = r.exec(a + w + b);
    if (!m || r.test(a + [...w].reverse().join('') + b)) return false;
    const covered = Math.min(a.length + w.length, m.index + m[0].length) - Math.max(a.length, m.index);
    return covered >= Math.min(4, w.length);
  });
  const tail = (kind === 'path' ? regex.replace(/\\([(|)])/g, '$1') : regex).replace(/\(\?:/g, '(').replace(/\[\.\]/g, '\\.');
  const source = SOURCE_END_RE[kind].test(tail) && !/\|/.test(tail.replace(/\([^()]*\)\$?$/, ''));
  const stem = PICK_STEM_RE.test(literal) || !!r && ['secret', 'secrets', 'credentials'].some((w) => ['js', 'ts', 'py', 'sh', 'md'].some((e) => r.test(`${w}.${e}`)));
  return { picks, stem, source };
}
function grepPick(pattern, fixed, extended) {
  const esc = /[.*+?^${}()|[\]\\]/g;
  const js = fixed ? pattern.replace(esc, '\\$&')
    : (extended ? pattern : pattern.replace(/\\([|(){}+?])|([|(){}+?])/g, (m, a, b) => a || `\\${b}`)).replace(/\[:(?:alpha|alnum|lower|upper):\]/g, 'a-z');
  return namePick(js);
}
function globPick(word) {
  const base = path.posix.basename(word);
  const js = base.replace(/[.+^$()|\\]/g, '\\$&').replace(/\{([^{}]*)\}/g, (m, a) => `(${a.replace(/,/g, '|')})`)
    .replace(/\*+/g, '.*').replace(/\?/g, '.').replace(/\[!/g, '[^');
  const out = namePick(js, 'glob');
  return { ...out, picks: /[*?[{]/.test(base) ? out.picks : secretPath(word) };
}
// All filters hold together: one of them picks, and none keeps source only (unless secrets.<ext> still gets through).
function mergePicks(list, state) {
  const out = state ? { ...state } : { picks: false, stem: false, source: false };
  for (const p of list) {
    if (p.picks) { out.picks = true; out.stem = out.stem || p.stem; }
    if (p.source) out.source = true;
  }
  return out;
}
const pickedState = (st) => !!st && st.picks && (!st.source || st.stem);
const NO_PICK = Object.freeze({ picks: false, stem: false, source: false });
const PICK = Object.freeze({ picks: true, stem: false, source: false });
// Several commands write to one stream: the stream is picked when any of them is.
function anyPicks(states) {
  const list = states.filter(Boolean);
  const hot = list.filter(pickedState);
  const source = list.length > 0 && list.every((x) => x.source);
  return hot.length ? { picks: true, stem: hot.some((x) => x.stem), source: false } : { picks: source && list.some((x) => x.picks), stem: false, source };
}
// find: which names reach the listing and each -exec. Every primary is joined by "and", -o and "," open another branch, ( ) nest.
// Returns { state, execs: [{ from, to, state }] }; a branch is a list of the name filters that hold there.
const FIND_ARG_RE = /^-(?:i?(?:name|path|wholename|regex|lname)|type|xtype|size|user|group|uid|gid|perm|links|inum|samefile|fstype|context|used|printf|fls|fprint0?|regextype|(?:max|min)depth|[acm](?:min|time)|(?:a|c)?newer\w*)$/;
function findPicks(args) {
  const nameTest = (a) => /^-i?(?:name|path|wholename|regex)$/.test(a);
  const pickOf = (a, v) => (/regex$/.test(a) ? namePick(v, 'path') : globPick(v));
  const execs = [];
  const listed = [];
  let acts = false;
  let unsure = false;
  let i = 0;
  const parse = (prefix, nested) => {
    const branches = [];
    let start = prefix; // a branch behind -o also runs for whatever a negated name in front of it left over
    let cur = prefix;
    let not = false;
    let left = [];
    const with1 = (alts, p) => alts.map((alt) => [...alt, p]);
    for (; i < args.length; i += 1) {
      const a = args[i];
      if (a === '!' || a === '-not') { not = !not; continue; }
      if (a === ')') { if (!nested) unsure = true; break; }
      if (['-o', '-or', ','].includes(a)) {
        branches.push(...cur);
        for (const p of left) start = with1(start, p);
        cur = start; left = []; not = false;
        continue;
      }
      if (a === '(') {
        i += 1;
        const from = i;
        const inner = parse(cur, true);
        if (args[i] !== ')') unsure = true;
        if (not) { if (args.slice(from, i).some((w) => w === '!' || w === '-not')) unsure = true; } else cur = inner;
        if (cur.length > 64) { unsure = true; cur = cur.slice(0, 64); }
      } else if (nameTest(a)) {
        const p = pickOf(a, args[i += 1] || '');
        if (!not) cur = with1(cur, p);
        else if (p.picks) left.push({ ...p, source: false });
      } else if (/^-(?:exec|ok)(?:dir)?$/.test(a)) {
        const end = args.findIndex((w, n) => n > i && (w === ';' || (w === '+' && args[n - 1] === '{}')));
        const to = end < 0 ? args.length : end;
        execs.push({ from: i + 1, to, alts: cur });
        acts = true;
        i = to;
      } else if (/^-(?:print|print0|printf|ls|fls|fprint\w*|delete)$/.test(a)) {
        acts = true;
        if (/^-print/.test(a)) listed.push(...cur);
        if (FIND_ARG_RE.test(a)) i += 1;
      } else if (FIND_ARG_RE.test(a)) i += 1;
      if (a !== '-a' && a !== '-and') not = false;
    }
    return [...branches, ...cur];
  };
  const all = parse([[]], false);
  const every = args.flatMap((a, k) => (nameTest(a) ? [{ ...pickOf(a, args[k + 1] || ''), source: false }] : []));
  const stateOf = (alts) => anyPicks((unsure ? every.map((p) => [p]) : alts).map((alt) => mergePicks(alt, null)));
  return { state: stateOf(acts ? listed : all), execs: execs.map((e) => ({ from: e.from, to: e.to, state: stateOf(e.alts) })) };
}
// What one pipeline stage does to the list of names: `before` is the state it receives (null when nothing is piped in).
function pickStage(name, args, before) {
  if (name === 'find') return findPicks(args).state;
  const operands = args.filter((a) => a && !a.startsWith('-') && !/^:[!^(]/.test(a));
  const globs = (words) => {
    const list = words.map(globPick);
    const all = list.length > 0 && list.every((p) => p.source);
    return mergePicks(list.map((p) => ({ ...p, source: all })), null);
  };
  if (name === 'ls' || name === 'echo' || name === 'printf') return globs(operands);
  if (name === 'git') return args.includes('ls-files') || args.includes('--name-only') ? globs(operands.slice(operands.indexOf('ls-files') + 1)) : null;
  if (name === 'fd' || name === 'fdfind') {
    const ext = args.flatMap((a, k) => (/^(?:-e|--extension)$/.test(a) ? [globPick(`*.${args[k + 1] || ''}`)] : []));
    const pattern = args.filter((a, k) => !a.startsWith('-') && !/^(?:-[etdESoj]|--(?:extension|type|(?:max-|min-|exact-)?depth|exclude|size|owner|threads))$/.test(args[k - 1] || ''));
    const all = ext.length > 0 && ext.every((p) => p.source);
    return mergePicks([...ext.map((p) => ({ ...p, source: all })), ...pattern.slice(0, 1).map((p) => namePick(p))], null);
  }
  if (name === 'rg' && args.includes('--files')) {
    return globs(args.flatMap((a, k) => (/^(?:-g|--i?glob)$/.test(a) ? [args[k + 1] || ''] : /^(?:-g.|--i?glob=)/.test(a) ? [a.replace(/^(?:-g|--i?glob=)/, '')] : []))
      .filter((g) => !g.startsWith('!')));
  }
  if (!before) return null;
  if (name === 'wc') return null;
  if (SECRET_GREP.has(name)) {
    const scope = grepScope(name, args);
    if (!scope) return before;
    if (scope.names || scope.files.length) return null; // counts, or the lines of other files
    if (args.some((a) => a === '--invert-match' || /^-[a-zA-Z]*v/.test(a))) return before;
    const extended = name !== 'grep' || args.some((a) => /^-[a-zA-Z]*[EP]/.test(a) || /^--(?:extended|perl)-regexp$/.test(a));
    const list = scope.patterns.flatMap((p) => p.split('\n')).map((p) => grepPick(p, scope.fixed, extended));
    const all = list.length > 0 && list.every((p) => p.source);
    return mergePicks(list.map((p) => ({ ...p, source: all })), before);
  }
  const program = (operands[0] || '').replace(/\s+/g, ' ');
  if (name === 'sed') { // `/re/p` with -n and `/re/!d` keep the matching names; anything else does not pick
    const m = /^\s*\/((?:[^/\\]|\\.)+)\/I?\s*(p|!\s*d|\{)/.exec(program);
    if (!m || (!m[2].startsWith('!') && !args.some((a) => /^-[a-zA-Z]*n/.test(a) || a === '--quiet' || a === '--silent'))) return before;
    const p = grepPick(m[1], false, args.some((a) => /^-[a-zA-Z]*[Er]/.test(a)));
    return mergePicks([/^\s*[;}]?\s*$/.test(program.slice(m[0].length)) && m[2] !== '{' ? p : { ...p, source: false }], before);
  }
  if (name === 'awk') {
    const all = /^\s*\/(?:[^/\\]|\\.)+\/\s*(?:&&\s*\/(?:[^/\\]|\\.)+\/\s*)*(?:\{\s*print(?:\s+\$0)?\s*;?\s*\})?\s*$/.test(program); // every test must hold
    const found = [...program.replace(/!\s*(?:~\s*)?\/(?:[^/\\]|\\.)*\//g, '').matchAll(/\/((?:[^/\\]|\\.)+)\//g)].map((m) => grepPick(m[1], false, true));
    return mergePicks(found.map((p) => ({ ...p, source: all && p.source })), before);
  }
  return before;
}
// A pipe or a backslash at the end of a line goes on to the next command, over blank lines too (comments are gone already).
// Same length and same segments, so indexes line up.
function joinedSegments(text, segs, depth = 0) {
  const joined = text.replace(/\\\n/g, '  ').replace(/(^|[^|])(\|&?)(\s+)/g, (m, a, b, c) => a + b + c.replace(/\n/g, ' '));
  if (joined === text) return segs;
  const out = expandSegments(joined, depth);
  return out.length === segs.length ? out : segs;
}
const GROUP_END = { '{': '}', if: 'fi', while: 'done', until: 'done', for: 'done', select: 'done', case: 'esac' };
const STDIN_FILTERS = new Set(['cat', 'head', 'tail', 'sort', 'uniq', 'tee', 'grep', 'egrep', 'rg', 'ugrep', 'sed', 'awk', 'cut', 'tr', 'tac', 'xargs']);
// Shell words in front of the command of one segment: { ends: closed groups, opens: opened groups (each with the
// function it is the body of), func: a function whose body has not started, body: what is left }.
function groupWords(text) {
  const out = { ends: [], opens: [], func: null, body: text };
  let m;
  while ((m = /^(\}|done|fi|esac)(?=[\s<>&)]|$)\s*/.exec(out.body))) { out.ends.push(m[1]); out.body = out.body.slice(m[0].length); }
  if (out.ends.length) return out;
  for (;;) {
    m = /^(?:function\s+([\w.-]+)\s*(?:\(\s*\))?|([\w.-]+)\s*\(\s*\))\s*/.exec(out.body);
    if (m) { out.func = m[1] || m[2]; out.body = out.body.slice(m[0].length); continue; }
    m = /^(\{|if|while|until|for|select|case|do|then|else|elif|!)(?=\s|$)\s*/.exec(out.body);
    if (!m) return out;
    if (GROUP_END[m[1]]) out.opens.push({ kind: m[1], func: m[1] === '{' ? out.func : null });
    if (m[1] === '{') out.func = null;
    if (/^(?:for|select|case)$/.test(m[1])) return out;
    out.body = out.body.slice(m[0].length);
  }
}
// Judge the segments of one script in order. Returns { hits: indexes of segments that print a picked file, state: what the whole
// script writes }. `vars` holds the shell variables that carry picked names, `input` is what the script reads on stdin.
// Groups ( … ), { …; }, loops, if and case are frames: a frame reads what is piped into it and writes what any command in it writes.
function pickedReads(segs, vars = new Set(), depth = 0, input = null, run = { left: 4000, funcs: new Map(), seen: new Map(), version: 0 }) {
  if ((run.left -= 1) < 0) throw new Error('too many nested scripts to judge');
  const hits = new Set();
  const scripts = new Map();
  const reads = []; // the stdin of each segment
  const id = (x) => String(x.lvl).split(':')[0];
  // The same body with the same variables, stdin and functions is judged once; a function that calls itself adds nothing.
  const once = (what, stdin, body) => {
    const memo = JSON.stringify([run.version, what, stdin, [...vars]]);
    if (!run.seen.has(memo)) {
      run.seen.set(memo, { hits: new Set(), state: null });
      if (depth < MAX_EXPAND_DEPTH) run.seen.set(memo, pickedReads(body(), new Set(vars), depth + 1, stdin, run));
    }
    return run.seen.get(memo);
  };
  const nested = (body, stdin) => {
    const text = rewriteProcSubst(body);
    return once(`$ ${text}`, stdin, () => joinedSegments(text, expandSegments(text, depth + 1), depth + 1));
  };
  const define = (name, body) => {
    const text = body.map((x) => x.text).join('\n');
    if ((run.funcs.get(name) || {}).text === text) return;
    run.funcs.set(name, { text, body });
    run.version += 1;
  };
  // Replace every reference to picked names in a text by PICKED; a $(…) that yields something else disappears.
  const resolve = (text) => {
    let out = text;
    for (const body of findSubstitutions(text)) {
      const yields = pickedState(nested(executableText(body), null).state);
      for (const form of [`$(${body})`, `\`${body}\``]) out = out.split(form).join(yields ? PICKED : '_');
    }
    return out.replace(/\$(?:\{!?([A-Za-z_]\w*)[^}]*\}|([A-Za-z_]\w*))/g, (m, a, b) => (vars.has(a || b) ? PICKED : m));
  };
  // Redirection signs count only as shell syntax: quoted or backslash-escaped ones are ordinary text.
  const syntaxOnly = (text) => {
    if (!/[<>]/.test(text)) return text; // nothing to tell apart, and most segments are like this
    const q = quoteMask(text);
    return text.split('').map((c, k) => (q[k] ? 'x' : c)).join('');
  };
  const hereString = (text) => {
    const at = syntaxOnly(text).indexOf('<<<');
    const m = at < 0 ? null : /^<<<\s*("[^"]*"|'[^']*'|\S+)/.exec(text.slice(at));
    return m ? { at, word: m[1] } : null;
  };
  // A quoted or escaped word such as '<<<<<<<' is an argument; the word judge must not read it as a redirection.
  const literalWords = (text) => {
    if (!/[<>]/.test(text)) return text;
    const syn = syntaxOnly(text);
    let out = '';
    let last = 0;
    for (const t of tokens(text)) {
      if (!commandRedirect(dequote(t.raw)) || commandRedirect(syn.slice(t.start, t.start + t.raw.length))) continue;
      out += `${text.slice(last, t.start)}_`;
      last = t.start;
    }
    return out + text.slice(last);
  };
  // The stdin a redirection gives (`<<< word`, `< file`, `< <(list)`), or undefined without one.
  const redirectedInput = (text) => {
    const here = hereString(text);
    if (here) return here.word.includes(PICKED) ? PICK : NO_PICK;
    const m = /(?:^|[^<\d&])0?<(?![<&>(])\s*/.exec(syntaxOnly(text));
    return m ? (/^["']?[^\s"']*\/picked\/\.env/.test(text.slice(m.index + m[0].length)) ? PICK : NO_PICK) : undefined;
  };
  const words = segs.map((seg) => groupWords(seg.text));
  // What follows the end of each opened group (its redirections), by `segment:number of the group in it`.
  const tails = new Map();
  const open = new Map();
  words.forEach((w, i) => {
    const key = id(segs[i]);
    if (!open.has(key)) open.set(key, []);
    w.ends.forEach(() => { const from = open.get(key).pop(); if (from) tails.set(from, w.body); });
    w.opens.forEach((g, n) => open.get(key).push(`${i}:${n}`));
  });
  const settle = (frame) => { if (frame.prev) frame.out.push(frame.prev.state); frame.prev = null; };
  const popFrame = (frames, seg) => { // close the innermost frame; its output becomes the last command of the frame around it
    const frame = frames.pop();
    settle(frame);
    const outer = frames[frames.length - 1];
    outer.prev = { state: frame.func ? null : anyPicks(frame.out), list: seg.list, pipe: seg.pipe };
    return frame;
  };
  segs.forEach((seg, i) => {
    const key = id(seg);
    if (!scripts.has(key)) { // a `bash -c` or $(…) body reads the stdin of the command it belongs to
      let owner = i - 1;
      while (owner >= 0 && segs[owner].sourceDepth >= seg.sourceDepth) owner -= 1;
      scripts.set(key, { frames: [{ lvl: null, input: i === 0 ? input : owner >= 0 ? reads[owner] : null, out: [], prev: null }], last: null, func: null });
    }
    const script = scripts.get(key);
    const { frames } = script;
    const w = words[i];
    const base = String(segs[i].lvl).endsWith(':0');
    // Leave the ( … ) that ended in front of this segment, enter the ones that start here.
    let left = false;
    const parens = () => frames.filter((x) => x.lvl);
    while (parens().length && (base || !parens().some((x) => x.lvl === seg.lvl)) && parens()[parens().length - 1].lvl !== seg.plvl) {
      while (!frames[frames.length - 1].lvl) popFrame(frames, script.last);
      popFrame(frames, script.last);
      left = true;
    }
    while (parens().some((x) => x.lvl === seg.lvl) && parens()[parens().length - 1].lvl !== seg.lvl) {
      while (!frames[frames.length - 1].lvl) popFrame(frames, script.last);
      popFrame(frames, script.last);
      left = true;
    }
    script.last = seg;
    let cur = frames[frames.length - 1];
    if (left && /^\d*[<>]/.test(seg.text) && cur.prev && cur.prev.list === seg.list && !commandPosition(seg.text, { decode: true }).head) {
      cur.prev.pipe = seg.pipe; // the redirections of the ( … ) that just ended
      reads[i] = null;
      return;
    }
    if (w.ends.length) {
      for (const end of w.ends) {
        let n = frames.length - 1;
        while (n > 0 && !frames[n].lvl && GROUP_END[frames[n].kind] !== end) n -= 1;
        if (n <= 0 || frames[n].lvl) continue;
        while (frames.length > n + 1) popFrame(frames, seg);
        const frame = popFrame(frames, seg);
        if (frame.func) define(frame.func, [{ ...segs[frame.from], text: frame.text || ':' }, ...segs.slice(frame.from + 1, i)]);
      }
      reads[i] = null;
      return;
    }
    const piped = !!cur.prev && cur.prev.pipe && seg.pipe && !seg.cond && cur.prev.list === seg.list;
    let stdin = piped ? cur.prev.state || NO_PICK : cur.input;
    if (piped) cur.prev = null; else settle(cur);
    let direct = piped;
    const enter = (frame, tail) => {
      const redirected = tail ? redirectedInput(resolve(tail)) : undefined;
      if (redirected !== undefined) stdin = redirected;
      cur = { lvl: null, input: stdin, out: [], prev: null, ...frame };
      frames.push(cur);
      direct = false;
    };
    if (!base && !parens().some((x) => x.lvl === seg.lvl)) {
      const next = segs.find((x, k) => k > i && x.lvl === seg.plvl);
      const tail = next && /^\d*</.test(next.text) ? next.text : '';
      if (!String(seg.plvl).endsWith(':0') && !parens().some((x) => x.lvl === seg.plvl)) enter({ lvl: seg.plvl }, '');
      enter({ lvl: seg.lvl }, tail);
    }
    w.opens.forEach(({ kind, func: own }, n) => {
      const func = own || (kind === '{' ? script.func : null);
      if (func) stdin = null;
      enter({ kind, func, from: i, text: w.body }, tails.get(`${i}:${n}`));
      if (func) script.func = null;
    });
    if (w.func) script.func = w.func;
    // The command itself.
    if (script.func && w.body.startsWith('(')) { // name() ( … )
      define(script.func, expandSegments(w.body.slice(1, closeParen(w.body, 1) < 0 ? undefined : closeParen(w.body, 1)), depth + 1));
      script.func = null;
      reads[i] = null;
      return;
    }
    const text = resolve(w.body);
    const redirected = redirectedInput(text);
    if (redirected !== undefined) { stdin = redirected; direct = true; }
    reads[i] = stdin;
    const done = (state) => { // names written to a file do not reach the pipe
      const toFile = /(?:^|[^\d&<>])(?:1|&)?>>?\|?(?![>&(])/.test(maskQuotes(text));
      cur.prev = { state: toFile ? null : state, list: seg.list, pipe: seg.pipe };
    };
    if (w.body.startsWith('(')) { // `do ( … )`, `{ ( … )`: one segment for the lexer
      const end = closeParen(w.body, 1);
      const sub = nested(w.body.slice(1, end < 0 ? undefined : end), stdin);
      if (sub.hits.size) hits.add(i);
      done(sub.state);
      return;
    }
    const mark = (name, on) => { if (on) vars.add(name); else vars.delete(name); };
    const loop = /^(?:for|select)\s+([A-Za-z_]\w*)\s+in\s([\s\S]*)$/.exec(text);
    const assign = /^(?:(?:export|local|declare|readonly|typeset)\s+(?:-\w+\s+)*)?([A-Za-z_]\w*)\+?=(\S*|\s{2,}[\s\S]*)$/.exec(text); // name=(…) arrives as `name=  …`
    if (loop || assign) {
      const [, name, value] = loop || assign;
      mark(name, value.includes(PICKED));
      done(null);
      return;
    }
    const here = hereString(text);
    const bare = here ? text.slice(0, here.at) + text.slice(here.at).replace(/^<<<\s*("[^"]*"|\S+)/, ' ') : text;
    const spelled = bare.replace(/(\s--(?:max-(?:args|procs|lines|chars)|delimiter|arg-file))\s+(?=\S)/g, '$1=');
    const { head, rest } = commandPosition(spelled, { retain: SECRET_RETAIN, decode: true });
    // Same words, for the judge of a command that is not a shell (a shell's script keeps its own redirections).
    const literal = literalWords(spelled);
    const args = literal === spelled ? rest : commandPosition(literal, { retain: SECRET_RETAIN, decode: true }).rest;
    const name = path.posix.basename(head || '');
    const fed = pickedState(stdin);
    if (['read', 'mapfile', 'readarray'].includes(name)) {
      const names = rest.filter((x) => /^[A-Za-z_]\w*$/.test(x));
      (names.length ? names : [name === 'read' ? 'REPLY' : 'MAPFILE']).forEach((n) => mark(n, fed));
      done(null);
      return;
    }
    const judge = (list) => list.length > 0 && secretInvocation(list, depth + 1);
    const inScript = (x) => x.replace(/\$(?:[@*0-9]|\{[@*0-9]\})/g, PICKED);
    const hasPick = rest.some((x) => x.includes(PICKED));
    const xargs = /(?:^|[\s/])(?:xargs|parallel)\s/.exec(maskQuotes(text));
    let state = pickStage(name, rest, direct || STDIN_FILTERS.has(name) ? stdin : null);
    if (xargs) {
      state = null; // the output of the command xargs runs; echo, ls and the like still print names
      if (fed && head) {
        const option = /\s(?:-I\s*|-i|--replace=)([^\s'"]+|'[^']*'|"[^"]*")/.exec(text.slice(xargs.index));
        const mark1 = option ? dequote(option[1]) : '{}';
        const replaces = !!option || /\s(?:-i|--replace)\s/.test(text.slice(xargs.index)) || (/parallel/.test(xargs[0]) && rest.some((x) => x.includes('{}')));
        const own = RM_SHELL_NAMES.has(name) ? rest : args;
        if (judge([head, ...(replaces ? own.map((x) => x.split(mark1).join(PICKED)) : [...own, PICKED])].map(inScript))) hits.add(i);
        const names = SECRET_GREP.has(name) && (grepScope(name, rest) || {}).names;
        if (names || ['echo', 'printf', 'ls', 'realpath', 'readlink', 'dirname', 'basename'].includes(name)) state = stdin;
      }
    } else if (run.funcs.has(name)) {
      const { body } = run.funcs.get(name);
      const sub = once(`f ${hasPick} ${name}`, stdin, () => body.map((x) => (hasPick ? { ...x, text: inScript(x.text) } : x)));
      if (sub.hits.size) hits.add(i);
      state = sub.state;
    } else if (RM_SHELL_NAMES.has(name)) {
      const k = rest.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
      const body = k >= 0 ? rest[k + 1] || '' : '';
      const sub = body ? nested(executableText(hasPick ? inScript(body) : body), stdin) : null;
      if (sub && sub.hits.size) hits.add(i);
      if (hasPick && judge([head, ...rest.map(inScript)])) hits.add(i);
      state = sub && sub.state;
    } else if (name === 'find') {
      for (const e of findPicks(rest).execs) {
        const own = RM_SHELL_NAMES.has(path.posix.basename(rest[e.from] || '')) ? rest : args;
        if (pickedState(e.state) && judge(own.slice(e.from, e.to).map((x) => inScript(x.split('{}').join(PICKED))))) hits.add(i);
      }
    } else if (head && hasPick && judge([head, ...args])) hits.add(i);
    if (rest.includes(PICKED) && ['echo', 'printf', 'ls', 'sort', 'uniq', 'comm', 'cut', 'paste', 'shuf'].includes(name)) state = PICK;
    done(state);
  });
  const first = segs.length ? scripts.get(id(segs[0])) : null;
  if (!first) return { hits, state: null };
  while (first.frames.length > 1) popFrame(first.frames, first.last);
  settle(first.frames[0]);
  return { hits, state: anyPicks(first.frames[0].out) };
}
// Fast-path pre-filter for detectSecretPrint: every detection path needs a path-like
// token (/, ~, $ expansion, backtick, heredoc), a reader/env/walk head, or a
// credential-named operand. A command with none of those cannot print a secret,
// so secretText() (segment expansion + per-segment position work) is skipped.
const SECRET_FASTPATH_RE = /[/~$`]|<<|\b(?:env|printenv|set|export|bash|sh|zsh|dash|git|cat|less|more|head|tail|bat|sed|awk|grep|egrep|rg|ugrep|find|docker|kubectl|systemctl|tmux|xargs|parallel|read|mapfile|readarray|strings|xxd|od|jq|python|python3|node|perl|ruby|fd|rg)\b|\.env|credentials?|secrets?|password|passwd|token|auth\.json|\.netrc|\.pgpass|my\.cnf|config_main\.php|dbdef\.h|\.service\.d|id_[A-Za-z0-9_-]|\.(?:pem|key|token)\b/i;
function detectSecretPrint(cmd, opts) {
  try {
    if (typeof cmd !== 'string' || !SECRET_FASTPATH_RE.test(cmd)) return null;
    const cwd = opts && typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : null;
    secretKeyWalkDeny = false;
    trackedCodeCache.clear();
    trackedCodeBudget = 40;
    const hit = secretText(cmd, 0, cwd);
    if (hit === -1) return null;
    // Name the triggering segment (1-based, by shell segment) so the rewrite targets one stage,
    // without echoing any command text.
    const segment = `（觸發段：第 ${hit + 1} 段）`;
    // The whole-dir key-name walk is the one case that gets the extra sentence (guardmsg4b).
    return { rule: 'secret-print', why: secretKeyWalkDeny ? SECRET_MESSAGE + SECRET_KEY_WALK_HINT + segment : SECRET_MESSAGE + segment };
  }
  catch (e) {
    if (opts && opts.strict) throw e; // the caller blocks what could not be judged
    return null; // same bounded/fail-open policy as the other Bash guard rules
  }
}

// Measure-session-usage fixed shape (PM 01MB1SYP, cards d-522f32f4 / d-d031e0de):
// the ONE Bash shape allowed to read a session file: `node scripts/measure-session-usage.js`
// with zero or one bare path argument, relative to the caller's cwd. The script itself
// only ever prints model/timestamp/token counts. No flags, no quotes, no globs,
// no metacharacters, no extra commands: anything wider is not this shape.
const MEASURE_USAGE_ARG_RE = /^\/?[A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)*$/;
function isMeasureUsageInvocation(command) {
  if (typeof command !== 'string' || /[\r\n]/.test(command)) return false;
  const parts = command.trim().split(/\s+/);
  if (parts.length < 2 || parts.length > 3) return false;
  if (parts[0] !== 'node' || parts[1] !== 'scripts/measure-session-usage.js') return false;
  if (parts.length === 3 && !MEASURE_USAGE_ARG_RE.test(parts[2])) return false;
  return true;
}
function isMeasureUsageAttempt(command) {
  if (typeof command !== 'string') return false;
  const parts = command.trim().split(/\s+/);
  return parts.length >= 2 && parts[0] === 'node' && parts[1] === 'scripts/measure-session-usage.js';
}

module.exports = {
  detectSecretPrint,
  findSubstitutions,
  commandPosition,
  segments,
  expandSegments,
  isMeasureUsageInvocation,
  isMeasureUsageAttempt,
};
