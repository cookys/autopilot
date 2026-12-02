'use strict';

// scripts/lib/bash-launch-rules.js — the ONE definition of the Bash-launch hazards that
// hooks/depth0-delegate-gate.js checks on every Bash call (all depths, BL-0019):
//   1. detach-no-wake (DENY)  — a trailing `&` or `setsid -f` (with or without nohup) starting a dispatch RAIL entrypoint
//      (one of the explicit RAIL_NAMES list below — observers such as dispatch-status.js and *.test.* files are
//      not rails, and never match the exact-name pattern) with nothing in the same command that wakes the session.
//      Only the COMMAND-POSITION word counts: `grep dispatch-review.sh x &` is not a launch.
//   2. pkill-self-match (DENY by default since BL-0148; knob off|warn|deny in the hook) — `pkill -f` / `pgrep -f` (also inside `$(…)`) whose pattern lacks the
//      `[x]` self-exclusion trick, so the pattern matches the Bash tool's own command line.
//   3. zsh-expansion (WARN, zsh only, never a deny) — a word starting with `=<char>` (zsh EQUALS
//      expansion) or an unquoted glob that matches nothing (zsh `nomatch` aborts the whole line).
//      Prefers silence: `**`, a partly-quoted word, a directory that cannot be read within the 50 ms budget,
//      or oversized input ⇒ no warning.
//   4. bare-ls (DENY by default, BL-0300; knob off|warn|deny) — a bare `ls` in command position.
//   5. rm-var-target (DENY by default; knob off|warn|deny) — recursive `rm` with a runtime-expanding target.
//   6. subagent-rm-outside-scratch (DENY by default; knob off|warn|deny) — subagent recursive `rm` with a literal target outside the session scratchpad.
//   7. rm-shared-dir (WARN by default; knob off|warn|deny) — recursive `rm` targeting an existing group/world-writable or foreign-owned directory outside the session scratchpad.
//   8. secret-print (BLOCK by default; knob block|warn|off) — commands that dump secret values; use safe-inspect.js.
//   9. rm-wrapped (DENY by default; knob off|warn|deny) — `rm` inside `sh -c` / `bash -c` / `zsh -c` (including prose inside
//      a heredoc inside `-c`), inside an executed heredoc, inside a `for`/`while` loop, or via `xargs rm` / `find -exec rm` /
//      `find -delete`. Rule: "To delete files, use one standalone rm command whose targets are literal paths under the
//      scratchpad or $TMPDIR. Never put rm inside sh -c / bash -c / zsh -c, a heredoc, or a for/while loop. Write briefs and
//      other text files with the Write tool, not a heredoc inside bash -c."
//  10. zsh-only-syntax (DENY by default; knob off|warn|deny) — zsh parameter flags `${(...)}`, glob qualifiers such as
//      `*(.)`, and `=(...)` temp-file process substitution outside quoted text: Claude Code cannot parse them and
//      would hold the call on a permission prompt that auto-denies. Single-quoted spans, double-quoted data (but NOT
//      `${(...)}` flags, which zsh still expands inside double quotes), comments, and heredoc bodies are ignored.
// Rules run on EXECUTABLE text (heredoc bodies / comments stripped by bash-wait-rules.js, except Rule 9's multi-line `-c` scan).
//
// scripts/lib/dispatch-detach.sh is NOT a launcher: it is a sourceable helper the read rails
// source to detach THEMSELVES (setsid supervisor + durable result file). Nothing to allow here.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { executableText } = require('./bash-wait-rules.js');


// Rail entrypoints that LAUNCH a worker (an explicit list: dispatch-status.js / dispatch-contract.js /
// dispatch-tree.js are observers and validators, not launchers). Never a *.test.* file.
const RAIL_NAMES = 'hetero|review|author|author-kimi|consult|discuss|explore|foreman|batch|anthropic-review|local-openai|plan-review|experience-critic|panel|from-scratch|research|vision-review';
// Any path (or none) in front of a listed rail file name counts: `cd scripts && bash dispatch-review.sh &`.
const RAIL_PATH_RE = new RegExp(`(?:^|/)dispatch-(?:${RAIL_NAMES})\\.(?:sh|js)$`);
const WAKE_HEADS = new Set(['wait']);
const WAKE_SCRIPT_RE = /(?:^|\/)wait-dispatch-results(?:\.[a-z]+)?$/;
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
      if (s[i + 1] === '&') i += 1; // `|&` (pipe stderr too)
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
function commandPosition(segText, opts = {}) {
  const w = opts.words || tokens(segText).map((t) => opts.decode ? dequote(t.raw) : unq(t.raw));
  let detach = false;
  let armStart = false;
  let bg = false; // `coproc`: always asynchronous, but a plain background job (`wait` does see it)
  let i = 0;
  while (i < w.length) {
    const a = w[i];
    if (opts.decode && REDIR_RE.test(a)) {
      if (REDIR_RE.exec(a)[1] === '') i += 1;
      i += 1; continue;
    }
    if (/^[A-Za-z_]\w*=/.test(a) || KEYWORDS.has(a)) { i += 1; continue; }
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

// Only a bare `wait` or `wait $!` / `wait "$!"` is guaranteed to wait for the rail just launched
// (`wait 999` waits for pid 999; redirections do not change that).
function waitsForAll(rest, pidVar = null) {
  const args = [];
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (/^(?:\d*(?:>\||[<>]{1,2}&?)|&>>?)$/.test(a)) { i += 1; continue; } // bare operator (`>|` too): skip its target word too
    if (/^(?:\d*[<>]|&>)/.test(a)) continue; // operator with the target attached
    args.push(a);
  }
  if (args.length === 0) return true;
  if (args.some((a) => a.startsWith('-'))) return false; // `wait -n` returns after ONE job
  // `wait $P1 $P2` waits for every listed job, so it is enough that one of them is THIS launch's pid:
  // `$!` itself, or `pid=$!` taken right after this launch.
  const mine = pidVar ? new RegExp(`^"?\\$(?:${pidVar}|\\{${pidVar}\\})"?$`) : null;
  return args.some((a) => /^"?\$!"?$/.test(a) || (mine && mine.test(a)));
}

// `pid=$!` straight after the launch at pos[idx] (same shell level, no other background launch in between).
function bangVarAfter(pos, idx) {
  const lvl = pos[idx].seg.lvl;
  for (let k = idx + 1; k < pos.length; k += 1) {
    const q = pos[k];
    if (q.seg.lvl !== lvl) continue;
    const m = /^([A-Za-z_]\w*)=("?)\$!\2$/.exec(q.seg.text);
    if (m) return { name: m[1], at: k };
    if (q.seg.bg || q.detach || q.bg) return null; // `$!` would name a later job
  }
  return null;
}

// Functions whose body runs a rail: name -> rail path. `f(){ rail x; }; f &` backgrounds the rail through f.
const FUNC_DEF_RE = /^(?:function\s+([A-Za-z_][\w.:-]*)(?:\s*\(\s*\))?|([A-Za-z_][\w.:-]*)\s*\(\s*\))\s*\{\s*(.*)$/;
const PAREN_FUNC_DEF_RE = /^(?:function\s+([A-Za-z_][\w.:-]*)(?:\s*\(\s*\))?|([A-Za-z_][\w.:-]*)\s*\(\s*\))\s*\(([\s\S]*)$/;
function functionRails(pos) {
  const map = new Map();
  let open = null;
  for (const p of pos) {
    const t = p.seg.text;
    const m = FUNC_DEF_RE.exec(t);
    if (!open) {
      // `f() ( rail x )`: the body is a subshell; the whole body sits in this one segment text.
      const pm = PAREN_FUNC_DEF_RE.exec(t);
      if (pm) {
        const railIn = pm[3].replace(/\)\s*$/, '').split(/[;\n&|]+/).map((x) => commandPosition(x).head).find((h) => isRail(h));
        if (railIn) map.set(pm[1] || pm[2], railIn);
        continue;
      }
      if (!m) continue;
      open = { name: m[1] || m[2], depth: 1, rail: null };
      const h = commandPosition(m[3]).head;
      if (isRail(h)) open.rail = h;
      continue;
    }
    if (m || /^\{(?:\s|$)/.test(t)) open.depth += 1;
    if (!open.rail && isRail(p.head)) open.rail = p.head;
    if (/^\}(?:\s|$)/.test(t)) {
      open.depth -= 1;
      if (open.depth === 0) { if (open.rail) map.set(open.name, open.rail); open = null; }
    }
  }
  return map;
}

// Does this detached rail launch carry every ledger arg its kind needs (stage rails: --ledger/--run-id/--stage,
// fixed rails: --ledger/--run-id, each followed by a real value word)? Only then does the rail write the .exit file.
// DISPATCH_DETACH=0 (detach switched off) keeps the rail inline: no .exit file, so it does not qualify.
function writesExitFile(p) {
  const m = /dispatch-([a-z-]+)\.(?:sh|js)$/.exec(p.head);
  const kind = m ? LEDGER_RAILS[m[1]] : undefined;
  if (!kind) return false;
  if (/(?:^|\s)DISPATCH_DETACH=["']?(?:0|false|no|off)["']?(?:\s|$)/i.test(p.seg.text)) return false;
  // foreman --resume re-enters a run inline (dispatch-foreman.sh detaches only when RESUME is 0): no .exit file.
  if (kind === 'fixed' && p.rest.includes('--resume')) return false;
  const have = (flag) => p.rest.some((w, i) => w === flag && i + 1 < p.rest.length
    && p.rest[i + 1] !== '' && !p.rest[i + 1].startsWith('-') && !/^\d*[<>&|]/.test(p.rest[i + 1]));
  return have('--ledger') && have('--run-id') && (kind === 'fixed' || have('--stage'));
}

// Rule 1. Returns { rule, why } or null.
function detectDetachNoWake(cmd) {
  const text = executableText(typeof cmd === 'string' ? cmd : '');
  const segs = expandSegments(text);
  const pos = segs.map((s) => ({ seg: s, ...commandPosition(s.text) }));
  const funcRail = functionRails(pos);
  // Wake-up only counts when the waiter script is itself a command word that runs AFTER the launch and in the
  // foreground (a waiter before the launch, or itself backgrounded, waits for nothing), or — for a plain trailing
  // `&` — a later `wait` in the SAME shell level (the script itself, one `( … )` subshell, or one `bash -c` / `$( )`
  // body: `bash -c 'rail & wait'` is fine). A `wait` cannot see a job that was `setsid -f` forked or that lives in
  // another shell level.
  for (let idx = 0; idx < pos.length; idx += 1) {
    const p = pos[idx];
    if (!p.head || !(p.detach || p.bg || p.seg.bg)) continue;
    const railHead = isRail(p.head) ? p.head : (funcRail.get(p.head) || null);
    if (!railHead) continue;
    if (pos.some((q, k) => k > idx && q.head && WAKE_SCRIPT_RE.test(q.head) && !q.seg.bg)) continue;
    // A `setsid -f` rail launched with EVERY ledger arg its kind needs lands `<ledger>.results/<id>.<stage>.exit`;
    // the NEXT call (an until-loop / Monitor on that file) is the wake-up, so this call needs no waiter.
    if (p.detach && railHead === p.head && writesExitFile(p)) continue;
    const shape = p.detach ? 'setsid-f' : 'amp';
    const bv = shape === 'amp' ? bangVarAfter(pos, idx) : null;
    if (shape === 'amp'
      && pos.some((q, k) => k > idx && q.head === 'wait' && q.seg.lvl === p.seg.lvl && !q.seg.bg && !q.seg.pipe
        && waitsForAll(q.rest, bv && k > bv.at ? bv.name : null))) continue;
    const rm = /dispatch-([a-z-]+)\.(?:sh|js)$/.exec(railHead);
    const fgRewrite = String(cmd || '')
      .replace(/^\s*(?:nohup\s+|setsid\s+(?:--fork|-f)\s+|setsid\s+)+/, '')
      .replace(/\s*&\s*$/, '')
      .trim() || `${railHead} ...`;
    return {
      rule: 'detach-no-wake',
      shape,
      rail: rm ? rm[1] : null,
      why: 'a dispatch rail entrypoint is launched in the background (trailing & / setsid -f) with nothing '
        + 'that can wake the session when it finishes',
      advice: launchAdvice(shape, rm ? rm[1] : null, !!p.seg.sub),
      rewrite: fgRewrite,
    };
  }
  return null;
}

// Rails that honour `--ledger/--run-id[/--stage]` and land `<ledger>.results/<run>.<stage>.exit`
// (dispatch-detach.sh via review/author/foreman, in-process in hetero). The other rails never write it.
const LEDGER_RAILS = { review: 'stage', author: 'stage', hetero: 'stage', foreman: 'fixed' };

// Second long-job recipe (the harness memory guard often kills run_in_background jobs): detach the rail with every
// ledger arg, then watch the .exit file from a separate call. The sleep runs in the shell, so it costs no tokens.
const exitWatch = (key) => 'Or, when the harness may kill long background jobs: launch `setsid -f <rail> … ` with all its '
  + 'ledger args as its OWN call (allowed: the .exit file is the wake-up source), then in a SECOND call use '
  + `run_in_background: true with \`timeout <seconds> bash -c 'until [ -f <ledger>.results/${key}.exit ]; do sleep 30; done'\` `
  + '(a depth-0 session may use the Monitor tool on that file instead; a subagent cannot, so it uses the until loop) — '
  + 'one completion notification, no tokens spent while waiting. ALWAYS set the timeout: any failed pre-check, a killed '
  + 'supervisor, foreman --resume and an exit 2 after the hetero detach write no .exit file, so an unbounded loop hangs '
  + 'forever. Use a fresh run-id per launch (or `rm -f` the .exit first) so a stale file cannot end the wait early; the '
  + 'stage name must not contain `.`. Do NOT grep a log '
  + 'for a string such as `rc=` as the completion signal: test output can print the same string and be mistaken for '
  + 'completion. Do not poll with short-interval ScheduleWakeup.';

// Only options that literally work for this (shape, rail) pair — see the recipe tests.
function launchAdvice(shape, rail, nested = false) {
  const parts = ["Short job (any rail): run it in the foreground with the Bash tool's run_in_background: true "
    + '(no nohup / setsid / &) — one completion notification.'];
  if (shape === 'amp' && nested) {
    parts.push('Or move the launch out of the `( )` / `$( )` / `bash -c` to the outermost shell, keep its `&` and put '
      + '`wait` after it (a `wait` outside cannot see a job started inside).');
  } else if (shape === 'amp') {
    parts.push('Or keep the `&` and put `wait` after it in the same command (the call blocks until the rail exits, '
      + 'bounded by the Bash tool timeout).');
  } else {
    parts.push('A bare `wait` does not wait for a `setsid -f` job.');
  }
  const kind = LEDGER_RAILS[rail];
  if (kind === 'stage') {
    parts.push('Long job: pass `--ledger <path> --run-id <id> --stage <name>` (all three — without them no .exit file '
      + 'is written) and chain the waiter with `&&` in the SAME command: `setsid -f <rail> … && node '
      + 'scripts/wait-dispatch-results.js --ledger <path> --expect <id>.<name> --timeout <seconds>` (bad rail args '
      + 'exit before any .exit file exists, so set --timeout to the longest wait you accept) — run that whole '
      + "command with `run_in_background: true` (it can outlast the Bash tool's 600 s foreground limit). "
      + exitWatch('<id>.<name>'));
  } else if (kind === 'fixed') {
    parts.push('Long job: pass `--ledger <path> --run-id <id>` (the stage is fixed) and chain the waiter with `&&` in '
      + 'the SAME command: `setsid -f <rail> … && node scripts/wait-dispatch-results.js --ledger <path> --expect '
      + '<id>.foreman --timeout <seconds>` (bad rail args exit before any .exit file exists, so set --timeout to '
      + 'the longest wait you accept) — run that whole command with `run_in_background: true` (it can outlast '
      + "the Bash tool's 600 s foreground limit). "
      + exitWatch('<id>.foreman'));
  } else {
    parts.push(`dispatch-${rail || '…'} never writes the .exit file wait-dispatch-results.js waits for, so only the `
      + 'option(s) above work for it.');
  }
  return parts.join(' ');
}

const PGREP_VALUE_FLAGS = new Set(['u', 'U', 'g', 'G', 'P', 's', 't', 'F', 'd', 'r', 'O']);
const PGREP_LONG_VALUE = new Set(['--euid', '--uid', '--group', '--pgroup', '--parent', '--session', '--terminal', '--pidfile', '--signal',
  '--delimiter', '--runstates', '--older', '--ns', '--nslist', '--env']);
const POSIX_CLASS = { alpha: 'a-zA-Z', digit: '0-9', alnum: 'a-zA-Z0-9', upper: 'A-Z', lower: 'a-z', space: '\\s', blank: ' \\t' };
// APPROXIMATION of what the Bash tool's own shell shows in /proc/<pid>/cmdline. Observed real shape:
// `/usr/bin/zsh -c source …snapshot… && eval '<call>' < /dev/null && pwd -P >| …` — the shell path varies by host and the call
// sits inside single quotes (each `'` becomes `'"'"'`). The load-bearing premise is only that the call text appears verbatim
// in the cmdline; the prefix just keeps `^`-anchored patterns from matching the call's first word.
const SELF_CMDLINE_PREFIX = "/usr/bin/zsh -c source /tmp/shell-snapshot.sh && eval '";
const PATTERN_MAX_LEN = 300; // longer patterns are not judged (null)
// Nested quantifiers / quantified alternation can backtrack exponentially in a JS RegExp: never run those.
// Scan the pattern: a `)` followed by `* + {` whose matching group (by depth, skipping `\x` escapes and `[...]` classes)
// holds a quantifier or `|` is catastrophic-prone, however many parens wrap it.
function scanRegex(pat, onOpen, onClose) {
  for (let i = 0; i < pat.length; i += 1) {
    const c = pat[i];
    if (c === '\\') { i += 1; continue; }
    if (c === '[') { // character class: `]` right after `[` / `[^` is literal
      let j = i + 1;
      if (pat[j] === '^') j += 1;
      if (pat[j] === ']') j += 1;
      while (j < pat.length && pat[j] !== ']') j += pat[j] === '\\' ? 2 : 1;
      i = j; continue;
    }
    if (c === '(') onOpen(i);
    else if (c === ')') onClose(i);
  }
}
function hasQuantOrAlt(s) {
  let found = false;
  let depthFree = s.replace(/\\./g, '').replace(/\[(?:\^?\]|\^)?[^\]]*\]/g, '');
  if (/[*+{|]/.test(depthFree)) found = true;
  return found;
}
function redosShaped(pat) {
  const stack = [];
  let bad = false;
  scanRegex(pat, (i) => stack.push(i), (i) => {
    const start = stack.pop();
    if (start === undefined || bad) return;
    if (/[*+{]/.test(pat[i + 1] || '') && hasQuantOrAlt(pat.slice(start + 1, i))) bad = true;
  });
  return bad;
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

// Plain `NAME=literal` assignment segments of this call (no `$`, backtick or glob in the value).
function literalAssignments(segs) {
  const vars = new Map();
  for (const sg of segs) {
    const m = /^(?:export\s+)?([A-Za-z_]\w*)=(\S*)$/.exec(sg.text);
    if (!m) continue;
    const v = dequote(m[2]);
    if (!/[$`]/.test(v)) vars.set(m[1], v);
  }
  return vars;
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

// Would `pgrep -f <pattern>` match this very call's shell? Test the pattern (ERE ~ JS RegExp) against the text the
// shell's cmdline carries. null = cannot tell (unresolved variable, unparsable regex): the caller falls back.
function patternMatchesSelf(pattern, raw, vars, flags) {
  let pat = pattern;
  if (/\$[A-Za-z_{]/.test(pat)) {
    pat = pat.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (all, a, b) => (vars.has(a || b) ? vars.get(a || b) : all));
    if (/\$[A-Za-z_{(]/.test(pat)) return null; // an unknown variable / substitution: unknowable
  }
  if (/\$\(|`/.test(pat)) return null;
  if (pat.length > PATTERN_MAX_LEN || redosShaped(pat)) return null; // unjudgeable: ReDoS guard
  pat = pat.replace(/\[:([a-z]+):\]/g, (all, n) => POSIX_CLASS[n] || all);
  if (flags.exact) pat = `^(?:${pat})$`;
  try { return new RegExp(pat, flags.icase ? 'i' : '').test(SELF_CMDLINE_PREFIX + raw.replace(/'/g, `'"'"'`)); } catch { return null; }
}

// Rule 2. Returns { rule, why, pattern } or null.
// A pattern is a self-match when it really matches the call's own command line (so `[fF]oo`, `^x`, `x\.py` are
// fine and `P=foo; pgrep -f "$P"` is not); the shapes scanned include heredoc scripts the call runs, `eval` /
// `watch` bodies, `\pkill` and `xargs pkill`.
function detectPkillSelfMatch(cmd) {
  const raw = typeof cmd === 'string' ? cmd : '';
  const top = expandSegments(executableText(raw));
  const vars = literalAssignments(top);
  const scripts = [top];
  for (const body of runHeredocBodies(raw, top)) scripts.push(expandSegments(executableText(body)));
  for (let si = 0; si < scripts.length && si < 8; si += 1) {
    for (const seg of scripts[si]) {
      const { head, rest } = commandPosition(seg.text);
      if (!head) continue;
      const name = dequote(head).replace(/^.*\//, '');
      if (name === 'eval' || name === 'watch') {
        // the words after `eval` / `watch [-n N …]` are a script
        let k = 0;
        if (name === 'watch') while (k < rest.length && /^-/.test(rest[k])) k += (rest[k] === '-n' || rest[k] === '--interval') ? 2 : 1;
        const bodyText = dequote(rest.slice(k).join(' '));
        if (bodyText) scripts.push(expandSegments(executableText(bodyText)));
        continue;
      }
      if (name !== 'pkill' && name !== 'pgrep') continue;
      const flags = { icase: false, exact: false };
      let full = false;
      for (const a of rest) {
        if (a === '--full') full = true;
        else if (a === '--ignore-case') flags.icase = true;
        else if (a === '--exact') flags.exact = true;
        else if (/^-[a-zA-Z]+$/.test(a) && !/^-[A-Z]{2,}$/.test(a)) {
          if (a.includes('f')) full = true;
          if (a.includes('i')) flags.icase = true;
          if (a.includes('x')) flags.exact = true;
        }
      }
      if (!full) continue;
      // The pattern is the first non-option word after the command; recover quoted multi-word patterns.
      // Options that take a value (`-u me`, `-P 1`, `-d ,`, `--uid me`) skip that value, so it is never the pattern.
      const toks = tokens(seg.text).map((t) => t.raw);
      const hi = toks.findIndex((t) => dequote(t).replace(/^.*\//, '') === name);
      let word;
      for (let i = hi + 1; i < toks.length; i++) {
        const t = toks[i];
        if (/^--[a-z-]+$/.test(t)) { if (PGREP_LONG_VALUE.has(t)) i += 1; continue; }
        if (/^-[a-zA-Z0-9]+$/.test(t)) {
          const signal = /^-[A-Z]{2,}[0-9]*$/.test(t) || /^-[0-9]/.test(t); // `-HUP`, `-9`: a signal, takes no value
          if (!signal && PGREP_VALUE_FLAGS.has(t[t.length - 1])) i += 1;
          continue;
        }
        if (t.startsWith('-')) continue;
        word = t; break;
      }
      if (word === undefined) continue;
      const pattern = dequote(word);
      const hit = patternMatchesSelf(pattern, raw, vars, flags);
      if (hit === false) continue;
      // Unjudgeable (unknown $VAR, unparsable regex): keep the old stance — a `[x]` bracket or a `$` means "assume fine".
      if (hit === null && (/\[[^\]\s]\]/.test(pattern) || /\$/.test(pattern))) continue;
      const bracketed = /^[A-Za-z0-9]/.test(pattern) ? `[${pattern[0]}]${pattern.slice(1)}` : null;
      const pkRewrite = bracketed ? raw.replace(word, `'${bracketed}'`) : 'kill "$(cat x.pid)"';
      return {
        rule: 'pkill-self-match',
        pattern,
        why: `${name} -f pattern "${pattern}" also matches this Bash call's own command line (the shell running it), `
          + 'so it can match and kill its own shell. Instead: read the PID from a pidfile (`kill "$(cat x.pid)"`), '
          + 'use the PID directly, or assemble the pattern in a variable from pieces so the whole literal never appears '
          + 'in the same command (`a=fo; b=o; pgrep -f "$a$b"`; an unresolvable `$VAR` pattern is not flagged), or bracket one '
          + "character (`'[f]oo'`)",
        rewrite: pkRewrite,
      };
    }
  }
  return null;
}

const GLOB_MAX_CHECKS = 3;
const GLOB_BUDGET_MS = 50; // HARD total: directory reads below poll the clock and give up (silently) past it
const ZSH_MAX_TEXT = 8192; // longer executable text: the zsh regexes can go quadratic — skip rule 3 entirely
const ZSH_MAX_TOKEN = 512;

// Does a single-level glob (`dir/*.ext`, `*.x`) match any entry? true / false, or null = cannot tell in
// time (deadline hit, extended-glob syntax, unreadable dir). Streams the directory with opendirSync and
// stops at the first match or the deadline — never a full listing of a huge directory.
function globHasMatch(raw, cwd, deadline) {
  const parts = raw.split('/');
  const gi = parts.findIndex((x) => /[*?[]/.test(x));
  if (gi !== parts.length - 1) return null; // a non-glob suffix after the glob part: not judged
  const g = parts[gi];
  if (/[(|<>~^#]/.test(g)) return null;
  let re = '';
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const e = g.indexOf(']', i + 2);
      if (e < 0) { re += '\\['; continue; }
      let cls = g.slice(i + 1, e);
      if (cls[0] === '!') cls = `^${cls.slice(1)}`;
      re += `[${cls.replace(/\\/g, '\\\\')}]`;
      i = e;
    } else re += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
  }
  let rx;
  try { rx = new RegExp(`^${re}$`); } catch { return null; }
  const dirPath = path.resolve(cwd, parts.slice(0, gi).join('/') || (raw.startsWith('/') ? '/' : '.'));
  const dotOk = g.startsWith('.');
  let d;
  try { d = fs.opendirSync(dirPath); } catch (e) { return e && e.code === 'ENOENT' ? false : null; }
  try {
    for (let n = 0; ; n += 1) {
      if ((n & 63) === 0 && Date.now() > deadline) return null;
      const ent = d.readSync();
      if (!ent) return false;
      if (!dotOk && ent.name.startsWith('.')) continue;
      if (rx.test(ent.name)) return true;
    }
  } catch { return null; } finally { try { d.closeSync(); } catch { /* closed */ } }
}

// Rule 3 (zsh only). Returns { rule, why, token } or null.
function detectZshExpansion(cmd, cwd) {
  let text = executableText(typeof cmd === 'string' ? cmd : '');
  if (text.length > ZSH_MAX_TEXT) return null; // before any regex: crafted `[a[a[a…` would be quadratic
  text = text.replace(/\[\[[\s\S]*?\]\]/g, ' ').replace(/\$?\(\([\s\S]*?\)\)/g, ' ');
  const allSegs = expandSegments(text);
  const t0 = Date.now();
  let globChecks = 0;
  // A `cd`/`pushd` anywhere means globs are relative to a directory we do not know.
  const hasCd = allSegs.some((sg) => { const h = commandPosition(sg.text).head; return h === 'cd' || h === 'pushd'; });
  for (const seg of allSegs) {
    if (seg.sh) continue; // `bash -c '…'` bodies run in bash, not zsh
    for (const { raw, masked } of tokens(seg.text)) {
      // zsh `=word` is command-path lookup and aborts the line (`=x` and `==` both report "= not found"
      // / "x not found"); only a lone `=` (e.g. `[ a = b ]`) is harmless.
      if (/^=./.test(masked)) {
        return {
          rule: 'zsh-expansion', token: raw,
          why: `zsh expands a word starting with "=" (${raw}) as a command-path lookup and aborts the line `
            + `("${raw.replace(/^=+/, '')} not found") — quote it ('${raw}') or use bash -c`,
          rewrite: String(cmd || '').replace(raw, `'${raw}'`),
        };
      }
      // Drop parameter forms (`$?`, `$*`, `${x:-*}`) and command substitutions before looking for globs.
      const bare = masked.replace(/\$\{[^}]*\}|\$\([^)]*\)?|\$[?*@#!$-]|`[^`]*`?/g, '');
      if (!/[*?]|\[[^\]]+\]/.test(bare)) continue;
      if (/\)$/.test(masked)) continue; // `case x in *)` branch label, not a word to expand
      if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(masked)) continue; // `x=*.zzq` assignment is not globbed
      // Stay silent when we cannot judge: backslash/quote/brace in the word, `**`, or the lookup runs out of time.
      if (/[\\'"{$]/.test(raw) || raw.includes('**') || bare !== masked) continue;
      if (hasCd || /^~/.test(raw)) continue; // cannot resolve / too broad: stay silent
      // Cost bounds (worst case was 5 s for `/*/*/*/*/*/*/*`): only single-level globs are resolved, at most
      // GLOB_MAX_CHECKS per command and GLOB_BUDGET_MS in total; past that we stay silent.
      if (raw.split('/').filter((part) => /[*?[]/.test(part)).length > 1) continue;
      if (!cwd || raw.length > ZSH_MAX_TOKEN) continue;
      if (globChecks >= GLOB_MAX_CHECKS || Date.now() - t0 > GLOB_BUDGET_MS) continue;
      globChecks += 1;
      if (globHasMatch(raw, cwd, t0 + GLOB_BUDGET_MS) !== false) continue; // matched, or could not tell
      return {
        rule: 'zsh-expansion', token: raw,
        why: `unquoted glob ${raw} matches nothing: zsh aborts the WHOLE line with "no matches found" `
          + '(bash passes it through literally) — quote it, or setopt nonomatch',
        rewrite: String(cmd || '').replace(raw, `'${raw}'`),
      };
    }
  }
  return null;
}

// Rule 10: catch zsh-only grammar before Claude Code's permission parser sees an invalid Bash command.
// Keep this lexical and narrow: ordinary substitutions, Bash parameter forms, and <(...) are valid Bash.
function zshExecutableText(cmd, depth = 0) {
  const source = executableText(cmd);
  if (depth >= 64) return source;
  let out = '';
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '$' && source[i + 1] === '(') {
      const end = closeParen(source, i + 2);
      if (end >= 0) {
        out += `$(${zshExecutableText(source.slice(i + 2, end), depth + 1)})`;
        i = end;
        continue;
      }
    }
    out += source[i];
  }
  return out;
}

function detectZshSyntax(cmd) {
  const raw = typeof cmd === 'string' ? cmd : '';
  if (raw.length > ZSH_MAX_TEXT) return null;
  const executable = zshExecutableText(raw);
  // `text` keeps double-quoted data: zsh still expands parameter flags inside double quotes
  // (`"${(L)e}"`), so the `${(...)` check runs on it. `uq` also blanks double-quoted data, because
  // zsh does no globbing and no `=(...)` substitution inside double quotes (`echo "*(note)"` is plain data).
  let text = '';
  let uq = '';
  let doubleQuoted = false;
  for (let i = 0; i < executable.length; i += 1) {
    if (executable[i] === '\\' && i + 1 < executable.length) {
      text += executable[i] + executable[i + 1];
      if (!doubleQuoted) uq += executable[i] + executable[i + 1];
      i += 1;
    } else if (executable[i] === '"') {
      doubleQuoted = !doubleQuoted;
      text += executable[i];
      uq += executable[i];
    } else if (!doubleQuoted && executable[i] === "'") {
      const end = executable.indexOf("'", i + 1);
      i = end < 0 ? executable.length : end;
      text += ' ';
      uq += ' ';
    } else if (doubleQuoted) {
      text += executable[i];
      uq += ' ';
    } else {
      text += executable[i];
      uq += executable[i];
    }
  }
  // The spec reason text: name the match, say why the call would stall, and offer the two rewrites.
  const why = (m) => `zsh-only syntax (${m}) — Claude Code cannot parse it and will hold the call on a permission prompt `
    + 'that auto-denies; rewrite in POSIX/bash (e.g. $(printf %s "$e" | tr A-Z a-z)) or wrap the command in bash -c \'...\'.';
  const sqRewrite = `bash -c '${raw.replace(/'/g, "'\\''")}'`;
  let match = text.match(/\$\{\s*\([^}]*\)\s*[^}]*\}/);
  if (match) return { rule: 'zsh-only-syntax', syntax: match[0], why: why(match[0]), rewrite: sqRewrite };
  match = uq.match(/(?<![A-Za-z0-9_\]<])=\([^)]*\)/);
  if (match) return { rule: 'zsh-only-syntax', syntax: match[0], why: why(match[0]), rewrite: sqRewrite };
  // A glob metacharacter immediately followed by (...) is a zsh qualifier; function definitions and subshells lack a glob.
  match = uq.match(/(?:\*\*?|\?|\[[^\]\s]+\])(?:[^\s'"`()]*)(\([^()\s]*[./NnOmM][^()\s]*\))/);
  if (match) return { rule: 'zsh-only-syntax', syntax: match[0], why: why(match[0]), rewrite: sqRewrite };
  return null;
}




// Array assignment bodies (`a=( ls -la )`, spanning lines) hold words, not commands: blank them out, but keep the
// command substitutions inside (`a=( $(ls) )`, backticks, `<(…)` already rewritten to `$(`).
// One linear pass, no regex backtracking and no fixed look-back: a small state machine recognises the target
// `NAME`, `NAME+`, `NAME[subscript]` (any length) at a word start, and enters the body only on `=(`.
// ---- Quote-aware preprocessing for detectBareLs -------------------------------------------------------------------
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

function detectBareLs(cmd) {
  try { return detectBareLsUnguarded(cmd); } catch { return null; } // pathological nesting overflows the stack: fail open
}
function detectBareLsUnguarded(cmd) {
  const rawCmd = typeof cmd === 'string' ? cmd : '';
  const exec = executableText(rawCmd);
  if (!exec.includes('ls')) return null; // cheap exit first: this hook runs on every Bash call
  // `<(…)` / `>(…)` process substitution runs its body as a command list, exactly like `$(…)`.
  const text = stripArrayAssigns(stripArithmetic(rewriteProcSubst(exec)));
  if (!/\bls\b/.test(text)) return null;
  let safeOffsets = text === `${rawCmd}\n`;
  const offsets = [];
  let found = false;
  for (const seg of expandSegments(text)) {
    if (seg.sh) continue;
    let afterTime = false; // `time` is a reserved word: its options (`-p`, `--`) are skipped with it, the command after still gets alias expansion
    const tokenInfo = tokens(seg.text);
    const toks = tokenInfo.map((t) => t.raw);
    for (let i = 0; i < toks.length; i += 1) {
      const raw = toks[i];
      if (afterTime && (raw === '-p' || raw === '--')) continue;
      if (raw === 'time') { afterTime = true; continue; }
      if (/^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(raw) || KEYWORDS.has(raw)) continue;
      // `coproc [NAME {] cmd`: coproc is a reserved word, the command after it is alias-expanded.
      if (raw === 'coproc') { if (/^[A-Za-z_]\w*$/.test(toks[i + 1] || '') && toks[i + 2] === '{') i += 1; continue; }
      // A leading redirection (`> f ls`, `2>/dev/null ls`, `<f ls`) does not end command position; a bare operator takes the next word as its target.
      const rd = REDIR_RE.exec(raw);
      if (rd) { if (rd[1] === '') i += 1; continue; }
      // `case x in a|b) ls`: skip the head and each arm label, the word after the label is a command.
      if (raw === 'case') { const k = toks.indexOf('in', i + 1); if (k < 0) break; i = k; continue; }
      if (/^\(?[^()\s]*\)$/.test(raw)) continue;
      // `ls () { … }` defines a function named ls; it is not a call.
      if (raw === 'ls' && /^\(/.test(toks[i + 1] || '')) break;
      if (raw === 'ls') {
        found = true;
        if (safeOffsets) {
          const absIdx = seg.start + tokenInfo[i].start;
          if (seg.sourceDepth === 0 && rawCmd.slice(absIdx, absIdx + 2) === 'ls') offsets.push(absIdx);
          else safeOffsets = false;
        }
        break;
      }
      break;
    }
  }
  if (!found) return null;
  let rewrite = null;
  if (safeOffsets && offsets.length > 0) {
    const unique = Array.from(new Set(offsets)).sort((a, b) => a - b);
    let out = '';
    let last = 0;
    for (const off of unique) {
      out += rawCmd.slice(last, off) + 'command ';
      last = off;
    }
    rewrite = out + rawCmd.slice(last);
  }
  return {
    rule: 'bare-ls',
    why: 'a bare `ls` in the Bash tool runs this machine\'s interactive alias/function (eza or similar) and can hang the whole call. '
      + 'Use `command ls` or `/bin/ls`, or the Glob / Read tools',
    rewrite,
  };
}

// Rule 5 (rm-var-target): a recursive `rm` (-r -R -rf -fr -Rf --recursive, flags before or after the targets, any
// prefix command such as sudo/env/nice) with a target word that expands at run time: `$VAR`, `${VAR}`, `$(…)`,
// a backtick. The deletion then depends on state the reader of the command cannot see. Rules run on EXECUTABLE
// text: quoted-heredoc bodies, comments, single-quoted and ANSI-C words are inert and never count; `$(…)` bodies,
// `bash -c` strings and function-less segments are scanned like any other segment. Non-recursive `rm $F` passes.
// The advice never says to mv a target into a trash dir: moving frees no disk. A hangar sweeper clears scratchpad trash
// dirs, but that is a last line of defence, not a normal way to delete.
function wordExpands(raw) {
  // Drop what the shell never expands: `\$`, `\``, single-quoted spans, ANSI-C `$'…'`; what is left is live text.
  const live = raw.replace(/\\[\s\S]/g, '').replace(/\$'[^']*'/g, '').replace(/'[^']*'/g, '');
  return /\$[A-Za-z_{(0-9@*#?!$-]|`/.test(live);
}
function detectRecursiveRmVar(cmd) {
  try { return detectRecursiveRmVarUnguarded(cmd); } catch { return null; } // pathological nesting overflows the stack: fail open
}
// A redirection word: `>`, `>>`, `2>`, `&>`, `<`, `<<<`, `>&2`, `2>&1`, `>"$LOG"`. Returns null when the word is not one,
// else { target: true } when the operator stands alone and the NEXT word is its file (not an rm target).
function redirectWord(raw) {
  const m = /^(?:\d*|&)(?:>>|>\||>&|<&|<<<|<<|>|<|&>)(.*)$/s.exec(raw) || /^&>>(.*)$/s.exec(raw);
  if (!m) return null;
  return { target: m[1] === '' };
}
function rmSegmentTargets(seg) {
  const { head, rest } = commandPosition(seg.text);
  if (!head || dequote(head).replace(/^.*\//, '') !== 'rm') return null;
  let recursive = false;
  let afterDd = false;
  let skipNext = false;
  const targets = [];
  // commandPosition strips the outer quotes of each word (unq); the quoting decides what expands, so read the raw words.
  const rawRest = rest.length ? tokens(seg.text).map((t) => t.raw).slice(-rest.length) : [];
  for (const w of rawRest) {
    if (skipNext) { skipNext = false; continue; } // the file word of a standalone redirection operator
    const redir = redirectWord(w);
    if (redir) { skipNext = redir.target; continue; } // a redirection is not an rm target
    const bare = dequote(w);
    const flag = !afterDd && /^-/.test(bare);
    if (flag && bare === '--') { afterDd = true; continue; }
    if (flag) {
      if (bare === '--recursive' || /^-[a-zA-Z]*[rR]/.test(bare)) recursive = true;
      continue;
    }
    targets.push(w);
  }
  return recursive ? targets : null;
}
function rmVarHit(seg) {
  const targets = rmSegmentTargets(seg);
  return targets ? targets.find(wordExpands) : undefined;
}
function detectRecursiveRmVarUnguarded(cmd) {
  const raw = typeof cmd === 'string' ? cmd : '';
  const exec = executableText(raw);
  if (!raw.includes('rm')) return null; // cheap exit first: this hook runs on every Bash call
  const prep = (e) => expandSegments(stripArrayAssigns(stripArithmetic(rewriteProcSubst(e))));
  const top = prep(exec);
  const vars = literalAssignments(top);
  // Like rule 2: heredoc bodies the call RUNS (`bash <<EOF`) and the words after `eval` are scripts of their own.
  const scripts = [top];
  for (const body of runHeredocBodies(raw, top)) scripts.push(prep(executableText(body)));
  for (let si = 0; si < scripts.length && si < 8; si += 1) {
    for (const seg of scripts[si]) {
      const pos = commandPosition(seg.text);
      if (pos.head && dequote(pos.head).replace(/^.*\//, '') === 'eval') {
        const bodyText = dequote(pos.rest.join(' '));
        if (bodyText) scripts.push(prep(executableText(bodyText)));
        continue;
      }
      const bad = rmVarHit(seg);
      if (bad === undefined) continue;
      let rmRewrite = 'rm -r <literal path under the scratchpad>';
      if (!/\$\(|`/.test(bad)) {
        let allResolved = true;
        const expanded = dequote(bad).replace(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/g, (_, a, b) => {
          const v = vars.get(a || b);
          if (v === undefined) { allResolved = false; return ''; }
          return v;
        });
        if (allResolved && expanded && !expanded.includes('$')) {
          rmRewrite = seg.text.replace(bad, expanded);
        }
      }
      return {
        rule: 'rm-var-target',
        why: `recursive rm with the expanding target ${bad} (\`$VAR\`, \`\${VAR}\`, \`$(…)\` or a backtick): what it deletes depends on state the command does not show. `
          + 'Expand the target to a literal path, check it lies under the scratchpad or a repo build directory, then remove that literal path; '
          + 'for a cargo project use `cargo clean` or one shared CARGO_TARGET_DIR across worktrees. '
          + 'Relax with AUTOPILOT_BASH_GUARD_RMVAR_MODE=warn|off (or depth0_delegate_gate.rm_var_target in ~/.autopilot/config.json)',
        rewrite: rmRewrite,
      };
    }
  }
  return null;
}

// ---- Rules 6 & 7: literal recursive-rm targets (subagent scratchpad boundary + shared-dir protection) ----
//
// Scratchpad probe & derivation contract (PM go 01M747MFS8):
//   - PreToolUse payload fields probed: `session_id` (always present on PreToolUse; subagents share the parent
//     `session_id` and carry a non-empty `agent_id`), `cwd` (session/subagent working directory, typically the
//     repo or worktree checkout, NOT necessarily inside the scratchpad), `transcript_path` (under
//     `$CLAUDE_CONFIG_DIR/projects/<slug>/…`, not the temp scratchpad). Note: `scratchpad_dir` has been observed
//     on `PermissionRequest` payloads in Claude Code 2.1.318 (`hooks/fixtures/permission-block-real.jsonl`), but is
//     not guaranteed across PreToolUse payloads or synthetic callers, so it is not relied upon as the sole source.
//   - Hook environment probed: Claude Code exports NO `*SCRATCH*` environment variable (`hooks/capture-payload.js`
//     dumps all `CLAUDE*`/`AUTOPILOT*` vars). Temp-root resolution uses `CLAUDE_CODE_TMPDIR || TMPDIR || os.tmpdir()`:
//     `CLAUDE_CODE_TMPDIR` honors Claude Code's explicit temp-dir override when set; `TMPDIR` is the reliable
//     host-level root on multi-account Linux hosts (where accounts set private `$HOME/.tmp`); `os.tmpdir()` is the
//     standard POSIX fallback when neither env var is set. No custom env var is invented.
//   - Contract: host scratchpad layout is `<tmp-root>/claude-<uid>/<project-slug>/<session_id>/scratchpad`.
//     The allowed session root for recursive `rm` by a subagent (and the exemption root for rule 7) is derived as
//     `<tmp-root>/claude-<uid>/*/<session_id>/` (strictly beneath `<session_id>/`, with `*` matching one non-empty
//     project-slug segment and `<session_id>` matching `payload.session_id`).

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

function collectRecursiveRmLiterals(cmd, baseCwd, homedir) {
  const raw = typeof cmd === 'string' ? cmd : '';
  if (!raw.includes('rm')) return [];
  const exec = executableText(raw);
  const prep = (e) => expandSegments(stripArrayAssigns(stripArithmetic(rewriteProcSubst(e))));
  const top = prep(exec);
  const scripts = [{ segs: top, initCwd: baseCwd }];
  const heredocs = runHeredocBodiesMeta(raw, top);
  const segCwd = new Map(); // top-level segment -> cwd of the shell that runs it (after its own cd)
  const out = [];
  for (let si = 0; si < scripts.length && si < 8; si += 1) {
    const { segs, initCwd } = scripts[si];
    // Per shell level: cwd, the current list, and what that list did to it. A `cd` only holds in the shell that runs it:
    // not in a pipeline member, not past the end of a backgrounded list, and a `cd` behind `&&`/`||` leaves the cwd
    // unknown (null, so rule 6 denies a relative target) from that point on.
    const stByLvl = new Map();
    // Apply a list boundary to a shell level's state: a backgrounded list never changed this shell's cwd.
    const settle = (st, listId) => {
      if (st.listId === listId) return;
      if (st.bgList) st.cwd = st.listStartCwd;
      st.listId = listId;
      st.listStartCwd = st.cwd;
      st.bgList = false;
      st.cdSeen = false;
    };
    // The cwd of a segment at or after the first `||` of its list: the list-start cwd while no cd/pushd/popd came earlier in the
    // list, otherwise unknown (null: an earlier cd may or may not have taken effect, rule 6 denies relative targets, rule 7 skips).
    const orCwd = (st) => (st.cdSeen ? null : st.listStartCwd);
    if (segs.length > 0 && typeof segs[0].lvl === 'string') {
      stByLvl.set(`${segs[0].lvl.split(':')[0]}:0`, { cwd: initCwd, listId: segs[0].list, listStartCwd: initCwd, bgList: false, cdSeen: false });
    }
    let activeCwd = initCwd;
    for (const seg of segs) {
      let st = stByLvl.get(seg.lvl);
      if (!st) {
        // A new `( )` level inherits its parent's cwd AFTER the parent's list boundary has been applied.
        const parent = seg.plvl ? stByLvl.get(seg.plvl) : null;
        if (parent) settle(parent, seg.list);
        // A level that starts at or after the parent list's first `||` inherits by the same rule as a segment there.
        const inherited = parent ? (seg.or ? orCwd(parent) : parent.cwd) : activeCwd;
        st = { cwd: inherited, listId: seg.list, listStartCwd: inherited, bgList: false, cdSeen: false };
        stByLvl.set(seg.lvl, st);
      } else settle(st, seg.list);
      // From the first `||` of a list to its end, whether an earlier `cd` of the list took effect is unknown (it did not if the
      // `||` branch runs), so such a segment uses the cwd the list started with (null when unknown: rule 6 then denies relative targets).
      const curCwd = seg.or ? orCwd(st) : st.cwd;
      activeCwd = curCwd;
      const pos = commandPosition(seg.text);
      if (pos.head && dequote(pos.head).replace(/^.*\//, '') === 'eval') {
        const bodyText = dequote(pos.rest.join(' '));
        if (bodyText) scripts.push({ segs: prep(executableText(bodyText)), initCwd: curCwd });
        continue;
      }
      if (seg.bg) st.bgList = true;
      if (!seg.pipe) {
        const cdName = commandPosition(seg.text).head;
        if (cdName && /^(?:cd|pushd|popd)$/.test(dequote(cdName))) st.cdSeen = true;
        const nextCwd = stepCd(seg, curCwd, homedir);
        if (nextCwd !== curCwd) {
          // A `cd` behind `&&`/`||` may not have run: the cwd of everything after it is unknown.
          st.cwd = seg.cond ? null : nextCwd;
          activeCwd = st.cwd;
        }
      }
      if (si === 0) segCwd.set(seg, seg.or ? curCwd : st.cwd);
      const targets = rmSegmentTargets(seg);
      if (!targets) continue;
      for (const w of targets) {
        if (wordExpands(w)) continue; // rule 5 owns runtime-expanded targets
        const parsed = parseRmLiteralWord(w, homedir);
        if (!parsed.text) continue;
        if (/^~(?!\/|$)/.test(w)) { // `~user`, `~+`, `~-`: bash resolves them to somewhere we cannot see
          out.push({ raw: w, text: parsed.text, trailingSlash: false, hasGlob: false, climbAfterGlob: false, resolved: null, parentResolved: null });
          continue;
        }
        if (parsed.hasGlob) {
          const parentResolved = path.isAbsolute(parsed.literalParent)
            ? path.resolve(parsed.literalParent)
            : (curCwd ? path.resolve(curCwd, parsed.literalParent) : null);
          out.push({
            raw: w, text: parsed.text, trailingSlash: parsed.trailingSlash,
            hasGlob: true, climbAfterGlob: parsed.climbAfterGlob, resolved: null, parentResolved,
          });
        } else {
          const resolved = path.isAbsolute(parsed.text)
            ? path.resolve(parsed.text)
            : (curCwd ? path.resolve(curCwd, parsed.text) : null);
          out.push({
            raw: w, text: parsed.text, trailingSlash: parsed.trailingSlash,
            hasGlob: false, climbAfterGlob: false, resolved, parentResolved: null,
          });
        }
      }
    }
    if (si === 0) {
      // A heredoc script starts in the cwd of the top-level segment that runs it (executableText strips the `<<TAG`
      // operator, so a shell-fed body is matched to the shell segments; segments that disagree, or none = unknown, null).
      const shellRe = new RegExp(`^\\s*(?:(?:sudo|env|time|exec|nohup|setsid)\\s+)*${SHELL_RE}\\b`);
      for (const h of heredocs) {
        const runners = top.filter((sg) => segCwd.has(sg) && (h.file ? executesFile([sg], h.file) : shellRe.test(sg.text)));
        const cwds = new Set(runners.map((sg) => segCwd.get(sg)));
        scripts.push({ segs: prep(executableText(h.body)), initCwd: cwds.size === 1 ? [...cwds][0] : null });
      }
    }
  }
  return out;
}

function tryRealpath(fsImpl, p) {
  try { return fsImpl.realpathSync(p); } catch { return null; }
}

function resolveTmpRoot(env = process.env) {
  const rawTmp = (typeof env.CLAUDE_CODE_TMPDIR === 'string' && env.CLAUDE_CODE_TMPDIR.trim())
    || (typeof env.TMPDIR === 'string' && env.TMPDIR.trim())
    || os.tmpdir();
  return path.resolve(rawTmp);
}

function matchesSessionLayout(candidatePath, tmpBase, uid, sessionId, allowSessionDirItself) {
  const claudeRoot = path.join(tmpBase, `claude-${uid}`);
  const rel = path.relative(claudeRoot, candidatePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  if (parts.length < (allowSessionDirItself ? 2 : 3)) return false;
  const [slug, sid] = parts;
  if (!slug || slug === '.' || slug === '..') return false;
  return sid === sessionId;
}

function isInsideSessionScratch(targetPath, opts = {}, flags = {}) {
  if (typeof targetPath !== 'string' || !targetPath) return false;
  const sessionId = typeof opts.sessionId === 'string' ? opts.sessionId.trim() : '';
  if (!sessionId || sessionId === '.' || sessionId === '..' || !/^[A-Za-z0-9._-]+$/.test(sessionId)) return false;
  const fsImpl = opts.fs || fs;
  const env = opts.env || process.env;
  const uid = typeof opts.uid === 'number' ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : -1);
  if (uid < 0) return false;
  const lexTmp = resolveTmpRoot(env);
  const realTmp = tryRealpath(fsImpl, lexTmp);
  const allowSessionDir = !!flags.allowSessionDirItself;
  const matchLex = matchesSessionLayout(targetPath, lexTmp, uid, sessionId, allowSessionDir);
  const matchReal = realTmp !== null && matchesSessionLayout(targetPath, realTmp, uid, sessionId, allowSessionDir);
  if (!matchLex && !matchReal) return false;
  if (realTmp === null) return true;
  let probe = targetPath;
  if (!flags.trailingSlash && !allowSessionDir) {
    try {
      if (fsImpl.lstatSync(targetPath).isSymbolicLink()) probe = path.dirname(targetPath);
    } catch { /* missing leaf: check ancestors below */ }
  }
  const activeBase = matchLex ? lexTmp : realTmp;
  while (probe && matchesSessionLayout(probe, activeBase, uid, sessionId, true)) {
    const rp = tryRealpath(fsImpl, probe);
    if (rp !== null) return matchesSessionLayout(rp, realTmp, uid, sessionId, true);
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return true;
}

// Rule 6 (subagent-rm-outside-scratch): when PreToolUse carries a non-empty `agent_id` (subagent), any recursive `rm`
// whose literal target resolves outside `<tmp-root>/claude-<uid>/*/<session_id>/` is denied by default.
function detectSubagentRmOutsideScratch(cmd, opts = {}) {
  try { return detectSubagentRmOutsideScratchUnguarded(cmd, opts); } catch { return null; }
}
function detectSubagentRmOutsideScratchUnguarded(cmd, opts = {}) {
  const agentId = opts && typeof opts.agentId === 'string' ? opts.agentId.trim() : '';
  if (!agentId) return null;
  const env = (opts && opts.env) || process.env;
  const cwd = (opts && typeof opts.cwd === 'string' && opts.cwd) ? path.resolve(opts.cwd) : process.cwd();
  const homedir = (opts && typeof opts.homedir === 'string' && opts.homedir) || env.HOME || os.homedir();
  const items = collectRecursiveRmLiterals(cmd, cwd, homedir);
  if (!items.length) return null;
  const uid = opts && typeof opts.uid === 'number' ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : -1);
  const sessionId = opts && typeof opts.sessionId === 'string' ? opts.sessionId.trim() : '';
  const scratchOpts = { sessionId, env, uid, fs: (opts && opts.fs) || fs };
  for (const it of items) {
    if (it.hasGlob) {
      const ok = !it.climbAfterGlob && it.parentResolved
        && isInsideSessionScratch(it.parentResolved, scratchOpts, { allowSessionDirItself: true, trailingSlash: true });
      if (ok) continue;
      const shown = it.parentResolved || '(unresolved working directory)';
      return {
        rule: 'subagent-rm-outside-scratch',
        target: it.raw,
        resolved: shown,
        why: `subagent recursive rm target ${it.raw} (glob parent ${shown}) resolves outside this session's scratchpad `
          + `(${resolveTmpRoot(env)}/claude-${uid >= 0 ? uid : '<uid>'}/*/${sessionId || '<missing-session-id>'}/). `
          + 'Subagents may only recursively delete inside their session scratchpad. '
          + 'Relax with AUTOPILOT_BASH_GUARD_SUBAGENT_RM_MODE=warn|off (or depth0_delegate_gate.subagent_rm in ~/.autopilot/config.json)',
        rewrite: `rm -r ${resolveTmpRoot(env)}/claude-${uid >= 0 ? uid : '<uid>'}/<project-slug>/${sessionId || '<session-id>'}/scratchpad/${path.posix.basename(it.raw)}`,
      };
    }
    const ok = it.resolved
      && isInsideSessionScratch(it.resolved, scratchOpts, { allowSessionDirItself: false, trailingSlash: it.trailingSlash });
    if (ok) continue;
    const shown = it.resolved || '(unresolved working directory)';
    return {
      rule: 'subagent-rm-outside-scratch',
      target: it.raw,
      resolved: shown,
      why: `subagent recursive rm target ${it.raw} (${shown}) resolves outside this session's scratchpad `
        + `(${resolveTmpRoot(env)}/claude-${uid >= 0 ? uid : '<uid>'}/*/${sessionId || '<missing-session-id>'}/). `
        + 'Subagents may only recursively delete inside their session scratchpad. '
        + 'Relax with AUTOPILOT_BASH_GUARD_SUBAGENT_RM_MODE=warn|off (or depth0_delegate_gate.subagent_rm in ~/.autopilot/config.json)',
      rewrite: `rm -r ${resolveTmpRoot(env)}/claude-${uid >= 0 ? uid : '<uid>'}/<project-slug>/${sessionId || '<session-id>'}/scratchpad/${path.posix.basename(it.raw)}`,
    };
  }
  return null;
}

// Rule 7 (rm-shared-dir): for ANY session (main or subagent), a recursive `rm` whose literal non-glob target exists
// outside the session scratchpad and is a group/world-writable directory (mode & 0o022) or owned by another uid
// triggers at least a warning (default warn; knob off|warn|deny).
function detectRmSharedDir(cmd, opts = {}) {
  try { return detectRmSharedDirUnguarded(cmd, opts); } catch { return null; }
}
function detectRmSharedDirUnguarded(cmd, opts = {}) {
  const env = (opts && opts.env) || process.env;
  const fsImpl = (opts && opts.fs) || fs;
  const cwd = (opts && typeof opts.cwd === 'string' && opts.cwd) ? path.resolve(opts.cwd) : process.cwd();
  const homedir = (opts && typeof opts.homedir === 'string' && opts.homedir) || env.HOME || os.homedir();
  const items = collectRecursiveRmLiterals(cmd, cwd, homedir);
  if (!items.length) return null;
  const uid = opts && typeof opts.uid === 'number' ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : -1);
  const sessionId = opts && typeof opts.sessionId === 'string' ? opts.sessionId.trim() : '';
  const scratchOpts = { sessionId, env, uid, fs: fsImpl };
  for (const it of items) {
    if (it.hasGlob || !it.resolved) continue; // unexpanded globs skip rule 7
    if (isInsideSessionScratch(it.resolved, scratchOpts, { allowSessionDirItself: false, trailingSlash: it.trailingSlash })) continue;
    let st;
    try {
      st = it.trailingSlash ? fsImpl.statSync(it.resolved) : fsImpl.lstatSync(it.resolved);
    } catch {
      continue;
    }
    if (!st || typeof st.isDirectory !== 'function' || !st.isDirectory()) continue;
    const sharedMode = (st.mode & 0o022) !== 0;
    const foreignOwner = uid >= 0 && typeof st.uid === 'number' && st.uid !== uid;
    if (!sharedMode && !foreignOwner) continue;
    const reasons = [];
    if (sharedMode) {
      const oct = `0${(st.mode & 0o777).toString(8).padStart(3, '0')}`;
      reasons.push(`${(st.mode & 0o002) ? 'world-writable' : 'group-writable'} (mode ${oct})`);
    }
    if (foreignOwner) reasons.push(`owned by uid ${st.uid} !== process uid ${uid}`);
    return {
      rule: 'rm-shared-dir',
      target: it.raw,
      resolved: it.resolved,
      why: `recursive rm targets shared/foreign directory ${it.raw} (${it.resolved}: ${reasons.join(', ')}) outside this session's scratchpad. `
        + 'Verify no other account or session shares this directory before deleting it. '
        + 'Configure with AUTOPILOT_BASH_GUARD_SHARED_RM_MODE=off|warn|deny (or depth0_delegate_gate.shared_rm in ~/.autopilot/config.json)',
      rewrite: `stat ${it.resolved}`,
    };
  }
  return null;
}

// Reuse the guard's lexer, segment expansion and prefix handling. No files or commands are opened here.
const SECRET_RETAIN = new Set(['env', 'bash', 'sh', 'dash', 'zsh']);
const SECRET_READERS = new Set(['cat', 'less', 'more', 'head', 'tail', 'bat', 'sed', 'awk', 'grep', 'egrep', 'rg', 'ugrep']);
const SECRET_GREP = new Set(['grep', 'egrep', 'rg', 'ugrep']);
const SECRET_GREP_NAME = /(?:^|[^A-Za-z0-9])(?:PASSWORD|PASSWD|SECRET|TOKEN|KEY)(?=$|[^A-Za-z0-9])/i;
const SECRET_MESSAGE = '這個指令會印出秘密。要檢查設定，請用 safe-inspect（自動遮罩），或用 grep -c / -l 只看有沒有、在哪一行。整行指令一起判斷：同一行若也在建檔或寫檔，請把建檔和讀取拆成兩次執行。';
function secretPath(word) {
  const base = path.posix.basename(word);
  return /^(?:\.env(?:\..*)?|.*\.env|config_main\.php|dbdef\.h|.*\.(?:pem|key|token)|auth\.json|credentials.*|.*secret.*|\.netrc|\.pgpass|my\.cnf)$/i.test(base)
    || (/^id_/.test(base) && !/\.pub$/.test(base))
    || /(?:^|\/)[^/]+\.service\.d\/[^/]+$/.test(word)
    || /(?:^|\/)systemd\/[^/]+\/[^/]+\.conf$/.test(word);
}
function secretWords(head, args, depth, sanitized = false) {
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
        return secretWords('env', [...tokens(args[i + 1] || '').map((t) => dequote(t.raw)), ...args.slice(i + 2)], depth + 1, sanitized);
      }
      if ((options && a.startsWith('-')) || /^[A-Za-z_]\w*=/.test(a)) continue;
      break;
    }
    return i >= args.length || secretInvocation(args.slice(i), depth + 1, sanitized);
  }
  if (['bash', 'sh', 'zsh', 'dash'].includes(name)) {
    const i = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    return i >= 0 && secretText(args[i + 1] || '', depth + 1);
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
    return args[i] === 'grep' && secretWords('grep', args.slice(i + 1), depth + 1, sanitized);
  }
  if (SECRET_READERS.has(name)) {
    if (name === 'sed' && !args.some((a) => /^-[a-zA-Z]*n/.test(a) || a === '--quiet' || a === '--silent')) return false;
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
        // -e/-f consume the rest of a short-option cluster, or the next word.
        // Their operands are never output flags (e.g. -e '-q|TOKEN').
        const shortPattern = SECRET_GREP.has(name) && /^-([a-zA-Z]*?)([ef])(.*)$/.exec(a);
        if (shortPattern) {
          if (/[lLcq]/.test(shortPattern[1])) safeOutput = true;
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
        if (SECRET_GREP.has(name) && (/^-[a-zA-Z]*[lLcq]/.test(a)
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
    return !safeOutput && !(sanitized && SECRET_GREP.has(name))
      && (files.some(secretPath) || searchPatterns.some((p) => SECRET_GREP_NAME.test(p)));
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
      return secretInvocation(args.slice(i), depth + 1);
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
function secretInvocation(words, depth, sanitized = false) {
  const pos = commandPosition('', { words, retain: SECRET_RETAIN, decode: true });
  return secretWords(pos.head, pos.rest, depth, sanitized);
}
function secretText(cmd, depth = 0) {
  if (depth > MAX_EXPAND_DEPTH) return false;
  const exec = executableText(typeof cmd === 'string' ? cmd : '');
  const text = stripArrayAssigns(stripArithmetic(rewriteProcSubst(exec)));
  const segs = expandSegments(text);
  return segs.some((seg, i) => {
    const pos = commandPosition(seg.text, { retain: SECRET_RETAIN, decode: true });
    const next = segs[i + 1];
    // Only an immediate pipe into a sanitizer exempts grep. A name elsewhere
    // in a list/conditional or after tee cannot prevent earlier value output.
    const sink = next && seg.pipe && next.pipe && !next.cond && next.lvl === seg.lvl && next.list === seg.list
      ? commandPosition(next.text, { decode: true }).head : null;
    const sanitized = !!sink && /^(?:mask-secrets|safe-inspect)(?:\.js)?$/.test(path.posix.basename(sink));
    return secretWords(pos.head, pos.rest, depth, sanitized);
  });
}
function detectSecretPrint(cmd) {
  try { return secretText(cmd) ? { rule: 'secret-print', why: SECRET_MESSAGE } : null; }
  catch { return null; } // same bounded/fail-open policy as the other Bash guard rules
}

// ---- Rule 9 (rm-wrapped): deny rm inside sh -c / bash -c / zsh -c, executed heredoc, loop, xargs, or find ----
// Rule text (also carried in subagent and hetero-hand briefs):
//   "To delete files, use one standalone rm command whose targets are literal paths under the scratchpad or $TMPDIR.
//   Never put rm inside sh -c / bash -c / zsh -c, a heredoc, or a for/while loop. Write briefs and other text files
//   with the Write tool, not a heredoc inside bash -c."
const RM_WRAPPED_REWRITE = 'rm inside sh -c / heredoc / loop cannot be permission-checked and stalls on a prompt. '
  + 'Rewrite as one standalone command: rm <literal path> [<literal path> ...] with paths under the scratchpad or $TMPDIR.';
const RM_WRAPPED_SHELL_C_REWRITE = `${RM_WRAPPED_REWRITE.slice(0, -1)}; `
  + 'write briefs and other text files with the Write tool, not a heredoc inside bash -c.';

const RM_SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash']);
const RM_RETAIN = new Set(['sh', 'bash', 'zsh', 'dash', 'xargs', 'find', 'eval', 'env']);
const RM_SHELL_VALUE_FLAGS = new Set(['--rcfile', '--init-file', '-O', '+O', '-o', '+o']);
const RM_XARGS_VALUE_FLAGS = new Set([
  '-I', '-J', '-L', '-n', '-P', '-s', '-a', '-d', '-E', '-R', '-S',
  '--arg-file', '--delimiter', '--eof', '--max-args', '--max-lines', '--max-procs', '--max-chars', '--process-slot-var', '--replace',
]);
const RM_FIND_ONE_ARG_PREDS = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-lname', '-ilname',
  '-samefile', '-newer', '-anewer', '-cnewer', '-type', '-xtype', '-perm', '-user', '-group', '-uid', '-gid',
  '-links', '-size', '-inum', '-mindepth', '-maxdepth', '-printf', '-fprint', '-fprint0', '-fls', '-fstype',
  '-atime', '-ctime', '-mtime', '-amin', '-cmin', '-mmin', '-used', '-regextype', '-files0-from',
]);
const RM_FIND_TWO_ARG_PREDS = new Set(['-fprintf']);
const RM_FIND_EXEC_PREDS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const RM_GIT_SUBCMD_RE = /(^|[^A-Za-z0-9_./-])git(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree|namespace)(?:=\S+|\s+\S+)|--[a-z-]+(?:=\S+)?|-[a-zA-Z]+))*\s+rm(?=$|[^A-Za-z0-9_.-])/g;
const RM_STANDALONE_IN_C_RE = /(?:^|[\s'"`;|&()[\]{}<>,:=!?])(?:\\|(?:[A-Za-z0-9_./-]*\/)?s?bin\/)?rm(?=$|[\s'"`;|&()[\]{}<>,:!?]|(?:\.(?=$|[\s'"`;|&()[\]{}<>,:!?])))/;

function shellWords(segText) {
  const s = String(segText);
  const out = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) break;
    let raw = '';
    let val = '';
    while (i < s.length && !/\s/.test(s[i])) {
      const c = s[i];
      if (c === "'") {
        const e = s.indexOf("'", i + 1);
        const stop = e < 0 ? s.length : e;
        raw += s.slice(i, stop + 1);
        val += s.slice(i + 1, stop);
        i = stop + 1;
        continue;
      }
      if (c === '$' && s[i + 1] === '"') {
        raw += '$';
        i += 1;
        continue;
      }
      if (c === '"') {
        const start = i;
        i += 1;
        while (i < s.length && s[i] !== '"') {
          if (s[i] === '\\' && i + 1 < s.length && '"$`\\\n'.includes(s[i + 1])) {
            if (s[i + 1] !== '\n') val += s[i + 1];
            i += 2;
            continue;
          }
          val += s[i];
          i += 1;
        }
        if (i < s.length && s[i] === '"') i += 1;
        raw += s.slice(start, i);
        continue;
      }
      if (c === '\\' && i + 1 < s.length) {
        raw += s.slice(i, i + 2);
        if (s[i + 1] !== '\n') val += s[i + 1];
        i += 2;
        continue;
      }
      raw += c;
      val += c;
      i += 1;
    }
    out.push({ raw, val });
  }
  return out;
}

function stripRedirWords(wordObjs) {
  const out = [];
  for (let i = 0; i < wordObjs.length; i += 1) {
    const r = /^(?:\d*|&)(?:>>|>\||>&|<&|<<<|<<|>|<|&>)(.*)$/s.exec(wordObjs[i].raw);
    if (r) {
      if (r[1] === '') i += 1;
      continue;
    }
    out.push(wordObjs[i].val);
  }
  return out;
}

// Multi-line quote-aware lexer: keeps multi-line '...', "...", and $'...' strings intact so a heredoc inside
// `bash -c '\ncat <<EOF\n... rm ...\nEOF\n'` remains part of the `-c` string, while extracting unquoted heredocs.
function lexScriptAndHeredocs(raw) {
  const s = String(raw);
  let exec = '';
  const heredocs = [];
  const rootCode = { k: 'code', p: 0, line: '', parent: null };
  const stack = [rootCode];
  let curCode = rootCode;
  let pending = [];
  let hdSeq = 0;
  let wordStart = true;
  let i = 0;
  while (i < s.length) {
    const top = stack[stack.length - 1];
    const c = s[i];
    if (top.k === 'sq') {
      exec += c;
      curCode.line += c;
      if (c === "'") stack.pop();
      i += 1;
      continue;
    }
    if (top.k === 'ansic') {
      if (c === '\\' && i + 1 < s.length) {
        const esc = s[i + 1];
        let rep = esc;
        if (esc === "'") rep = "'\"'\"'";
        else if (esc === 'n') rep = '\n';
        else if (esc === 't') rep = '\t';
        else if (esc === 'r') rep = '\r';
        else if (esc === '\\') rep = '\\';
        exec += rep;
        curCode.line += rep;
        i += 2;
        continue;
      }
      if (c === "'") {
        exec += "'";
        curCode.line += "'";
        stack.pop();
        i += 1;
        continue;
      }
      exec += c;
      curCode.line += c;
      i += 1;
      continue;
    }
    if (top.k === 'dq') {
      if (c === '\\' && i + 1 < s.length) {
        const pair = s.slice(i, i + 2);
        exec += pair;
        if (s[i + 1] !== '\n') curCode.line += pair;
        i += 2;
        continue;
      }
      if (c === '"') {
        exec += c;
        curCode.line += c;
        stack.pop();
        i += 1;
        continue;
      }
      if (c === '$' && s[i + 1] === '(' && s[i + 2] !== '(') {
        exec += '$(';
        const nextCode = { k: 'code', p: 1, line: '', parent: curCode };
        stack.push(nextCode);
        curCode = nextCode;
        wordStart = true;
        i += 2;
        continue;
      }
      if (c === '`') {
        exec += c;
        const nextBt = { k: 'bt', p: 0, line: '', parent: curCode };
        stack.push(nextBt);
        curCode = nextBt;
        wordStart = true;
        i += 1;
        continue;
      }
      exec += c;
      curCode.line += c;
      i += 1;
      continue;
    }
    if (c === '\\' && i + 1 < s.length) {
      const pair = s.slice(i, i + 2);
      exec += pair;
      if (s[i + 1] !== '\n') curCode.line += pair;
      wordStart = false;
      i += 2;
      continue;
    }
    if (c === '$' && s[i + 1] === "'") {
      exec += "'";
      curCode.line += "'";
      stack.push({ k: 'ansic', p: 0 });
      wordStart = false;
      i += 2;
      continue;
    }
    if (c === "'") {
      exec += c;
      curCode.line += c;
      stack.push({ k: 'sq', p: 0 });
      wordStart = false;
      i += 1;
      continue;
    }
    if (c === '"') {
      exec += c;
      curCode.line += c;
      stack.push({ k: 'dq', p: 0 });
      wordStart = false;
      i += 1;
      continue;
    }
    if (c === '`') {
      exec += c;
      if (top.k === 'bt') {
        const done = stack.pop();
        curCode = done.parent;
        curCode.line += '`_`';
        wordStart = false;
      } else {
        const nextBt = { k: 'bt', p: 0, line: '', parent: curCode };
        stack.push(nextBt);
        curCode = nextBt;
        wordStart = true;
      }
      i += 1;
      continue;
    }
    if (top.k === 'code' && c === '$' && s[i + 1] === '(' && s[i + 2] !== '(') {
      exec += '$(';
      const nextCode = { k: 'code', p: 1, line: '', parent: curCode };
      stack.push(nextCode);
      curCode = nextCode;
      wordStart = true;
      i += 2;
      continue;
    }
    if (top.k === 'code' && top.p > 0) {
      if (c === '(') top.p += 1;
      else if (c === ')') {
        top.p -= 1;
        if (top.p === 0 && stack.length > 1) {
          exec += c;
          const done = stack.pop();
          curCode = done.parent;
          curCode.line += '$(_)';
          wordStart = false;
          i += 1;
          continue;
        }
      }
    }
    if (c === '#' && wordStart) {
      const nl = s.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<' && s[i + 2] !== '(') {
      const hm = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z0-9_.-]+))/.exec(s.slice(i, i + 200));
      if (hm) {
        const tag = hm[2] !== undefined ? hm[2] : (hm[3] !== undefined ? hm[3] : hm[4]);
        hdSeq += 1;
        const token = `<<__HD_${hdSeq}__`;
        curCode.line += ` ${token} `;
        pending.push({ tag, dash: hm[1] === '-', frame: curCode, token });
        i += hm[0].length;
        wordStart = true;
        continue;
      }
    }
    if (c === '\n') {
      const pendingBatch = pending;
      const introSnapshots = pendingBatch.map((h) => {
        let intro = h.frame.line;
        if (pendingBatch.length > 1) {
          for (const other of pendingBatch) {
            if (other !== h && other.frame === h.frame) intro = intro.replace(other.token, '');
          }
        }
        return intro;
      });
      exec += '\n';
      curCode.line = '';
      i += 1;
      if (pendingBatch.length) {
        for (let hi = 0; hi < pendingBatch.length; hi += 1) {
          const h = pendingBatch[hi];
          const bodyLines = [];
          while (i < s.length) {
            let nl = s.indexOf('\n', i);
            if (nl < 0) nl = s.length;
            const line = s.slice(i, nl).replace(/\r$/, '');
            i = nl < s.length ? nl + 1 : s.length;
            if ((h.dash ? line.replace(/^\t+/, '') : line) === h.tag) break;
            bodyLines.push(line);
          }
          heredocs.push({ intro: introSnapshots[hi], body: bodyLines.join('\n') });
        }
        pending = [];
      }
      wordStart = true;
      continue;
    }
    wordStart = /[\s;&|({]/.test(c);
    exec += c;
    curCode.line += c;
    i += 1;
  }
  return { exec, heredocs };
}

function unwrapRmCommandWords(words, depth = 0) {
  if (depth > MAX_EXPAND_DEPTH || !words.length) return { head: null, rest: [] };
  const pos = commandPosition('', { words, retain: RM_RETAIN, decode: true });
  if (!pos.head) return { head: null, rest: [] };
  const base = path.posix.basename(pos.head);
  if (base === 'env') {
    let i = 0;
    let opts = true;
    for (; i < pos.rest.length; i += 1) {
      const a = pos.rest[i];
      if (opts && a === '--') { opts = false; continue; }
      if (opts && (a === '-u' || a === '--unset' || a === '-C' || a === '--chdir')) { i += 1; continue; }
      if (opts && (a === '-S' || a === '--split-string')) {
        const splitWords = stripRedirWords(shellWords(pos.rest[i + 1] || ''));
        return unwrapRmCommandWords([...splitWords, ...pos.rest.slice(i + 2)], depth + 1);
      }
      if ((opts && a.startsWith('-')) || /^[A-Za-z_]\w*=/.test(a)) continue;
      break;
    }
    return unwrapRmCommandWords(pos.rest.slice(i), depth + 1);
  }
  return pos;
}

function shellCScriptFromArgs(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--' || a === '-') return null;
    if (RM_SHELL_VALUE_FLAGS.has(a)) { i += 1; continue; }
    if (/^--[a-z-]+=/.test(a)) continue;
    if (a.startsWith('--')) continue;
    if (/^\+[a-zA-Z]+$/.test(a)) continue;
    if (/^-[a-zA-Z]+$/.test(a)) {
      const flags = a.slice(1);
      if (flags.includes('c')) {
        const oCount = (flags.match(/[oO]/g) || []).length;
        return i + 1 + oCount < args.length ? args[i + 1 + oCount] : null;
      }
      if (flags.includes('o') || flags.includes('O')) {
        i += (flags.match(/[oO]/g) || []).length;
      }
      continue;
    }
    return null;
  }
  return null;
}

function hasStandaloneRmInShellC(cBody) {
  const withoutGitRm = String(cBody).replace(RM_GIT_SUBCMD_RE, '$1git');
  return RM_STANDALONE_IN_C_RE.test(withoutGitRm);
}

function scanDirectRmCommand(rawScript, depth) {
  if (depth > MAX_EXPAND_DEPTH || !rawScript) return false;
  const { exec, heredocs } = lexScriptAndHeredocs(rawScript);
  const clean = stripArrayAssigns(stripArithmetic(rewriteProcSubst(exec)));
  const allSegs = expandSegments(clean);
  for (const seg of allSegs) {
    const pos = unwrapRmCommandWords(stripRedirWords(shellWords(seg.text)), depth);
    if (!pos.head) continue;
    const base = path.posix.basename(pos.head);
    if (base === 'rm' && !/^\(/.test(pos.rest[0] || '')) return true;
    if (base === 'eval' && scanDirectRmCommand(pos.rest.join(' '), depth + 1)) return true;
  }
  for (const h of heredocs) {
    if (heredocRuns(h.intro, allSegs).runs && scanDirectRmCommand(h.body, depth + 1)) return true;
  }
  return false;
}

function checkShellCBody(cBody, depth) {
  if (cBody === null || cBody === undefined) return null;
  if (hasStandaloneRmInShellC(cBody) || scanWrappedRmRaw(cBody, depth) !== null || scanDirectRmCommand(cBody, depth)) {
    return { rule: 'rm-wrapped', shape: 'shell-c', why: RM_WRAPPED_SHELL_C_REWRITE };
  }
  return null;
}

function checkDirectUtilityWords(words, wrapperShape, depth) {
  if (depth > MAX_EXPAND_DEPTH || !words.length) return null;
  const pos = unwrapRmCommandWords(words, depth);
  if (!pos.head) return null;
  const base = path.posix.basename(pos.head);
  if (base === 'rm') return { rule: 'rm-wrapped', shape: wrapperShape, why: RM_WRAPPED_REWRITE };
  if (RM_SHELL_NAMES.has(base)) {
    const cBody = shellCScriptFromArgs(pos.rest);
    const ch = checkShellCBody(cBody, depth + 1);
    if (ch) return ch;
  }
  if (base === 'xargs') return checkXargsWords(pos.rest, depth + 1);
  if (base === 'find') return checkFindWords(pos.rest, depth + 1);
  return null;
}

function checkXargsWords(args, depth) {
  if (depth > MAX_EXPAND_DEPTH) return null;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--') { i += 1; break; }
    if (!a.startsWith('-') || a === '-') break;
    if (RM_XARGS_VALUE_FLAGS.has(a)) { i += 2; continue; }
    if (/^--(?:arg-file|delimiter|eof|max-args|max-lines|max-procs|max-chars|process-slot-var|replace)=/.test(a)) { i += 1; continue; }
    if (/^-[IJLnPsadERS].+/.test(a)) { i += 1; continue; }
    if (/^-[0rtpx]+[IJLnPsadERS]$/.test(a)) { i += 2; continue; }
    if (/^-[0rtpx]+[IJLnPsadERS].+/.test(a)) { i += 1; continue; }
    i += 1;
  }
  if (i >= args.length) return null;
  return checkDirectUtilityWords(args.slice(i), 'xargs', depth);
}

function checkFindWords(args, depth) {
  if (depth > MAX_EXPAND_DEPTH) return null;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '-D') { i += 2; continue; }
    if (/^-(?:[HLP]|O\d*)$/.test(a)) { i += 1; continue; }
    break;
  }
  for (; i < args.length; i += 1) {
    const a = args[i];
    if (a === '-delete') return { rule: 'rm-wrapped', shape: 'find-delete', why: RM_WRAPPED_REWRITE };
    if (RM_FIND_ONE_ARG_PREDS.has(a) || /^-newer[a-zA-Z]{2}$/.test(a)) { i += 1; continue; }
    if (RM_FIND_TWO_ARG_PREDS.has(a)) { i += 2; continue; }
    if (RM_FIND_EXEC_PREDS.has(a)) {
      const execWords = [];
      i += 1;
      while (i < args.length && args[i] !== ';') {
        if (args[i] === '+' && execWords[execWords.length - 1] === '{}') break;
        execWords.push(args[i]);
        i += 1;
      }
      if (execWords.length) {
        const hit = checkDirectUtilityWords(execWords, 'find-exec', depth + 1);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function inspectWrappedRmWords(words, inLoop, depth) {
  if (depth > MAX_EXPAND_DEPTH || !words.length) return null;
  const pos = unwrapRmCommandWords(words, depth);
  if (!pos.head) return null;
  const base = path.posix.basename(pos.head);
  if (RM_SHELL_NAMES.has(base)) {
    const cBody = shellCScriptFromArgs(pos.rest);
    const ch = checkShellCBody(cBody, depth + 1);
    if (ch) return ch;
  }
  if (base === 'xargs') {
    const xh = checkXargsWords(pos.rest, depth + 1);
    if (xh) return xh;
  }
  if (base === 'find') {
    const fh = checkFindWords(pos.rest, depth + 1);
    if (fh) return fh;
  }
  if (base === 'eval') {
    const evalBody = pos.rest.join(' ');
    const eh = scanWrappedRmRaw(evalBody, depth + 1);
    if (eh) return eh;
    if (inLoop && scanDirectRmCommand(evalBody, depth + 1)) {
      return { rule: 'rm-wrapped', shape: 'loop', why: RM_WRAPPED_REWRITE };
    }
  }
  if (inLoop && base === 'rm' && !/^\(/.test(pos.rest[0] || '')) {
    return { rule: 'rm-wrapped', shape: 'loop', why: RM_WRAPPED_REWRITE };
  }
  return null;
}

function scanWrappedRmExec(cleanText, inheritedLoop, depth) {
  if (depth > MAX_EXPAND_DEPTH) return null;
  const segs = segments(cleanText);
  let loopDepth = inheritedLoop ? 1 : 0;
  let braceLoopDepth = 0;
  for (const seg of segs) {
    const maskedTrim = maskQuotes(seg.text).trim();
    if (/^done(?:\s|[<>0-9&}]|$)/.test(maskedTrim)) {
      loopDepth = Math.max(inheritedLoop ? 1 : 0, loopDepth - 1);
    } else if (/^\}(?:\s|[<>0-9&]|$)/.test(maskedTrim) && braceLoopDepth > 0) {
      braceLoopDepth -= 1;
      loopDepth = Math.max(inheritedLoop ? 1 : 0, loopDepth - 1);
    }
    const afterKw = maskedTrim.replace(/^(?:(?:do|then|else|elif|\{|!|time)\s+)+/, '');
    let braceCmdWords = null;
    if (/^(?:for|while|until)\b/.test(afterKw)) {
      loopDepth += 1;
      if (/^for\b[^{]*\{/.test(afterKw)) {
        braceLoopDepth += 1;
        const braceIdx = seg.text.indexOf('{');
        if (braceIdx >= 0) {
          braceCmdWords = stripRedirWords(shellWords(seg.text.slice(braceIdx + 1).replace(/\}\s*$/, '')));
        }
      }
    }
    const inLoop = loopDepth > 0;
    const words = stripRedirWords(shellWords(seg.text));
    const hit = inspectWrappedRmWords(words, inLoop, depth);
    if (hit) return hit;
    if (braceCmdWords && braceCmdWords.length) {
      const bh = inspectWrappedRmWords(braceCmdWords, true, depth);
      if (bh) return bh;
    }
    if (seg.text.length <= SEG_MAX_TEXT) {
      for (const sub of findSubstitutions(seg.text)) {
        const subHit = scanWrappedRmRaw(sub, depth + 1, inLoop);
        if (subHit) return subHit;
      }
    }
  }
  return null;
}

function scanWrappedRmRaw(rawText, depth = 0, inheritedLoop = false) {
  if (depth > MAX_EXPAND_DEPTH || !rawText) return null;
  const { exec, heredocs } = lexScriptAndHeredocs(rawText);
  const clean = stripArrayAssigns(stripArithmetic(rewriteProcSubst(exec)));
  const execHit = scanWrappedRmExec(clean, inheritedLoop, depth);
  if (execHit) return execHit;
  if (heredocs.length) {
    const allSegs = expandSegments(clean);
    for (const h of heredocs) {
      if (!heredocRuns(h.intro, allSegs).runs) continue;
      const nested = scanWrappedRmRaw(h.body, depth + 1, false);
      if (nested) return nested;
      if (scanDirectRmCommand(h.body, depth + 1)) {
        return { rule: 'rm-wrapped', shape: 'heredoc', why: RM_WRAPPED_REWRITE };
      }
    }
  }
  return null;
}

function hasWrappedRmCandidateChars(raw) {
  if (raw.includes('r') && raw.includes('m')) return true;
  return raw.includes('f') && raw.includes('i') && raw.includes('n') && raw.includes('d')
    && raw.includes('-') && raw.includes('e') && raw.includes('l') && raw.includes('t');
}

function detectWrappedRm(cmd) {
  try {
    const raw = typeof cmd === 'string' ? cmd : '';
    if (!hasWrappedRmCandidateChars(raw)) return null;
    return scanWrappedRmRaw(raw, 0, false);
  } catch {
    return null; // bounded/fail-open on pathological nesting
  }
}

module.exports = {
  detectWrappedRm,
  detectSecretPrint,
  detectRecursiveRmVar,
  detectSubagentRmOutsideScratch,
  detectRmSharedDir,
  isInsideSessionScratch,
  detectBareLs,
  globHasMatch,
  launchAdvice,
  findSubstitutions,
  detectDetachNoWake,
  detectPkillSelfMatch,
  patternMatchesSelf,
  detectZshExpansion,
  detectZshSyntax,
  segments,
  expandSegments,
};
