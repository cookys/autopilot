'use strict';
/**
 * bash-lexer — static (never executing) Bash command lexer shared by the G6 guards (plan project/plans/2026-12-04-g6-leak-gates.md, P0).
 * Extracted verbatim from the retired hooks/pm-terminal-call-guard.js. Node >= 20.10, built-ins only.
 */

const WRAPPERS = new Set(['timeout', 'nice', 'ionice', 'sudo', 'doas', 'env', 'command', 'exec', 'time', 'nohup', 'stdbuf', 'setsid']);
const WRAPPER_VALUE = new Set(['-u', '-g', '-h', '-p', '-C', '-U', '-D', '-R']);
const CONTROL = new Set(['do', 'then', 'else', 'elif', '!']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);

// Split into simple commands. Each: { words: [{ text, dyn }], before, after } where before/after is the separator.
// Substitutions found outside single quotes are lexed on their own and flagged sub.
function lex(command) {
  const segs = [];
  let words = [];
  let cur = null;
  let before = '';
  const subs = [];
  const push = () => { if (cur !== null) { words.push(cur); cur = null; } };
  const endSeg = (sep) => {
    push();
    if (words.length) segs.push({ words, before, after: sep });
    words = [];
    before = sep;
  };
  let i = 0;
  const n = command.length;
  while (i < n) {
    const c = command[i];
    if (c === "'") {
      const j = command.indexOf("'", i + 1);
      const end = j < 0 ? n : j;
      cur = cur || { text: '', dyn: false };
      cur.text += command.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      cur = cur || { text: '', dyn: false };
      i += 1;
      while (i < n && command[i] !== '"') {
        if (command[i] === '\\' && i + 1 < n) { cur.text += command[i + 1]; i += 2; continue; }
        if (command[i] === '$' || command[i] === '`') {
          cur.dyn = true;
          const s = grabSub(command, i);
          if (s) { subs.push(s.inner); cur.text += command.slice(i, s.next); i = s.next; continue; }
        }
        cur.text += command[i];
        i += 1;
      }
      i += 1;
    } else if (c === '\\' && command[i + 1] === '\n') { i += 2;
    } else if (c === '\\' && i + 1 < n) {
      cur = cur || { text: '', dyn: false };
      cur.text += command[i + 1];
      i += 2;
    } else if (c === '$' || c === '`') {
      cur = cur || { text: '', dyn: false };
      cur.dyn = true;
      const s = grabSub(command, i);
      if (s) { subs.push(s.inner); cur.text += command.slice(i, s.next); i = s.next; } else { cur.text += c; i += 1; }
    } else if (c === ';' || c === '\n') { endSeg(';'); i += 1;
    } else if (c === '&' && command[i + 1] === '&') { endSeg('&&'); i += 2;
    } else if (c === '|' && command[i + 1] === '|') { endSeg('||'); i += 2;
    } else if (c === '|') { endSeg('|'); i += 1;
    } else if (c === '&' && (command[i - 1] === '>' || command[i + 1] === '>')) { cur = cur || { text: '', dyn: false }; cur.text += c; i += 1;
    } else if (c === '&') { endSeg('&'); i += 1;
    } else if (c === '(' || c === ')' || c === '{' || c === '}') {
      if (cur === null) { i += 1; } else { cur.text += c; i += 1; }
    } else if (c === ' ' || c === '\t') { push(); i += 1;
    } else if (c === '#' && cur === null) {
      // A word that begins with # is a comment through the end of the line. `#` glued to a word (a#b, $#) is not.
      while (i < n && command[i] !== '\n') i += 1;
    } else { cur = cur || { text: '', dyn: false }; cur.text += c; i += 1; }
  }
  endSeg('');
  return { segs, subs };
}

function grabSub(s, i) {
  if (s[i] === '`') {
    const j = s.indexOf('`', i + 1);
    const end = j < 0 ? s.length : j;
    return { inner: s.slice(i + 1, end), next: end + 1 };
  }
  if (s[i] === '$' && s[i + 1] === '(') {
    const j = matchParen(s, i + 1);
    return j < 0 ? { inner: s.slice(i + 2), next: s.length } : { inner: s.slice(i + 2, j), next: j + 1 };
  }
  return null;
}

// Drop env assignments and wrapper commands (timeout 60, nice -n 5, ...) from the front.
function normalize(words) {
  let k = 0;
  for (;;) {
    while (k < words.length && (CONTROL.has(words[k].text) || /\)$/.test(words[k].text) || words[k].text === 'function')) k += 1;
    if (k < words.length && words[k].text === 'case') {
      const e = words.findIndex((x, ix) => ix > k && /\)$/.test(x.text));
      if (e > k) k = e + 1;
    }
    while (k < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k].text)) k += 1;
    if (k < words.length && WRAPPERS.has(words[k].text)) {
      k += 1;
      while (k < words.length && (words[k].text.startsWith('-') || /^[0-9.]+[smhd]?$/.test(words[k].text))) {
        k += WRAPPER_VALUE.has(words[k].text) ? 2 : 1;
      }
      continue;
    }
    break;
  }
  return words.slice(k);
}

// A heredoc body is text, not commands: keep the `<<EOF` line, drop everything up to its delimiter.
function stripHeredocs(command) {
  return command.replace(/<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?=\n|$)/g, (m) => m.slice(0, m.indexOf('\n')));
}

// What the read-back checks look at: commands only. One pass drops shell comments (an unquoted `#` that starts a
// word) and heredoc bodies, so a `<<X` written in a comment opens nothing and a body never changes quote state.
function commandText(command) {
  let out = '';
  const pending = []; // heredoc delimiters whose bodies start at the next newline
  let quote = null;
  let wordStart = true;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    // Shell syntax only: unquoted, or inside a `"$( ... "` substitution.
    if (c === '<' && command[i - 1] !== '<' && (!quote || (quote === '"' && /\$\([^()]*$/.test(out)))) {
      const m = /^<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(command.slice(i, i + 200));
      if (m) pending.push(m[2]);
    }
    if (c === '\n' && pending.length) {
      let at = i;
      for (const word of pending.splice(0)) {
        const end = new RegExp(`\\n[ \\t]*${word}(?=\\n|$)`).exec(command.slice(at));
        if (end) at += end.index + end[0].length;
      }
      if (at > i) { i = at - 1; continue; }
    }
    if (c === '\\' && quote !== "'") {
      out += c + (command[i + 1] || '');
      if (command[i + 1] !== '\n') wordStart = false;
      i += 1;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '#' && wordStart) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i += 1;
      continue;
    } else if (c === "'" || c === '"') {
      quote = c;
    }
    wordStart = !quote && /[\s;|&()]/.test(c);
    out += c;
  }
  return out;
}

function stdoutDiverted(words) {
  return words.some((w) => /^(?:&>>?|1?>>?)/.test(w.text));
}

// The script passed to `bash|sh|zsh|dash -c` or to `eval`. null when this simple command is neither.
function shellScriptBody(words) {
  const w = normalize(words);
  if (!w.length) return null;
  const head = w[0].text.split('/').pop();
  if (head === 'eval') {
    if (w.length < 2) return null;
    return w.slice(1).map((x) => x.text).join(' ');
  }
  if (!SHELLS.has(head)) return null;
  const idx = w.findIndex((x) => x.text === '-c' || /^-[a-z]*c$/.test(x.text));
  if (idx < 0 || idx + 1 >= w.length) return null;
  return w[idx + 1].text;
}

// Index of the `)` that matches `(` at openIdx, respecting quotes, comments and
// the unpaired `)` that ends a `case` pattern. -1 if it never closes.
function matchParen(command, openIdx) {
  let depth = 1;
  let quote = null;
  let j = openIdx + 1;
  const cases = []; // paren depth at each open `case`
  const atCommand = (at) => /(?:^|[;&|(){}\n]|\b(?:then|do|else))[ \t]*$/.test(command.slice(openIdx, at));
  while (j < command.length && depth > 0) {
    const c = command[j];
    if (quote) {
      if (quote === '"' && c === '\\') { j += 2; continue; }
      if (c === quote) quote = null;
      j += 1;
      continue;
    }
    if (c === '\\') { j += 2; continue; }
    if (c === "'" || c === '"') { quote = c; j += 1; continue; }
    if (c === '#' && /[\s;|&(]/.test(command[j - 1])) {
      while (j < command.length && command[j] !== '\n') j += 1;
      continue;
    }
    const word = /[ce]/.test(c) && !/[\w$-]/.test(command[j - 1]) && /^(?:case|esac)(?![\w=-])/.exec(command.slice(j, j + 5));
    if (word && atCommand(j)) {
      if (word[0] === 'case') cases.push(depth); else cases.pop();
      j += 4;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')' && cases[cases.length - 1] !== depth) depth -= 1;
    if (depth > 0) j += 1;
  }
  return depth === 0 ? j : -1;
}

module.exports = { lex, grabSub, normalize, stripHeredocs, commandText, stdoutDiverted, shellScriptBody, matchParen, WRAPPERS, WRAPPER_VALUE, CONTROL, SHELLS };
