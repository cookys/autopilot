'use strict';

// scripts/lib/recursive-rm-rules.js — the ONE definition of "is this recursive delete dangerous", used by
// hooks/depth0-delegate-gate.js on every Bash call. The command text is parsed and walked; nothing is executed.
//
// Denied (operator ruling 2026-12-25):
//   rm-var-target  the path may be empty: a variable, $(…) or backtick the same command does not prove non-empty.
//   (a plain rm is held to the same rules only when it names a glob, a list, or home / root itself)
//   rm-home-root   the path is the home directory, the root directory, a parent of home, everything directly in them, or "";
//                  with -r, also any glob directly in root, and one directly in home with at most one fixed character (~/a*, ~/.*).
//   rm-wrapped     the same two questions inside sh -c / a heredoc fed to a shell / a loop / xargs / find, still unanswered.
// Allowed: a written-out path; $HOME/x while HOME is not changed; ${X:?}; a variable set earlier on the same level to a fixed path, or to mktemp when a
// failed mktemp cannot reach the rm (`X=$(mktemp -d) && …`, or `set -e` before it) or the variable is the whole target. A trap body is judged with the values
// at the trap command; a variable changed after it counts as unknown. A function body is judged at each call, with that
// call's arguments; one that is only defined passes unless it names home or root, or something unread may call it. Text the
// parser cannot read is denied when it seems to hold a recursive delete.
//
// Values are plain strings in which private-use characters stand for what is not known:
const U = '\uE010'; // unknown, may be empty
const S = '\uE011'; // the path mktemp made
const M = '\uE012'; // the same, but a failed mktemp (empty) can still reach this point
const G = '\uE013'; // unknown but not empty: ${X:?}
const L = '\uE014'; // a list of paths read from somewhere, may be empty
const T = '\uE015'; // ~user, ~+, ~-, or ~ after HOME was changed
const STAR = '\uE000'; const QM = '\uE001'; const LB = '\uE002'; // live glob characters
const OB = '\uE003'; const CB = '\uE004'; const CM = '\uE005'; const TL = '\uE006'; // live { } , ~
const LIVE = { '*': STAR, '?': QM, '[': LB, '{': OB, '}': CB, ',': CM, '~': TL };
const PLAIN = Object.fromEntries(Object.entries(LIVE).map(([k, v]) => [v, k]));

const fs = require('fs');
const os = require('os');
const path = require('path');
const { findSubstitutions, commandPosition } = require('./bash-launch-rules.js');

const MAX_NEST = 60;
const MAX_SCRIPT = 8;
const MAX_ALTS = 64;
const MAX_CALLS = 256; // function calls followed in one command
const CWD = '/cwd'; // stands for the directory among changed names
class Unreadable extends Error {}
const fail = (why) => { throw new Unreadable(why); };
const toText = (v) => v.replace(/[\uE000-\uE006]/g, (c) => PLAIN[c]);
const unknown = (v) => /[\uE010\uE012\uE014\uE015]/.test(v);

// ---- Parser: shell text -> lists of commands. Anything outside this grammar throws Unreadable. ----
const REDIR = /(?:\d+|\{\w+\})?(?:&>>|&>|<<<|<<-|<<|<>|<&|<(?!\()|>>|>\||>&|>(?!\())/y;
const RESERVED = /(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|select|function|coproc|time|\{|\}|!|\[\[)(?=[\s;&|()<>]|$)/y;
const CLOSING = new Set(['then', 'elif', 'else', 'fi', 'do', 'done', 'esac', '}']);

class Parser {
  constructor(text) { this.s = text; this.i = 0; this.depth = 0; this.heredocs = []; }

  nest(fn) {
    if ((this.depth += 1) > MAX_NEST) fail('巢狀太深');
    const r = fn();
    this.depth -= 1;
    return r;
  }

  newline() {
    this.i += 1;
    for (const h of this.heredocs.splice(0)) {
      const body = [];
      while (this.i < this.s.length) {
        let e = this.s.indexOf('\n', this.i);
        if (e < 0) e = this.s.length;
        const line = this.s.slice(this.i, e).replace(/\r$/, '');
        this.i = Math.min(e + 1, this.s.length);
        const cut = h.dash ? line.replace(/^\t+/, '') : line;
        if (cut === h.tag) break;
        body.push(cut);
      }
      h.redir.body = body.length ? `${body.join('\n')}\n` : '';
      if (!h.quoted) h.redir.parts = new Parser(h.redir.body).dq(true);
    }
  }

  blanks(lines = false) {
    for (;;) {
      const c = this.s[this.i];
      if (c === ' ' || c === '\t' || c === '\r') this.i += 1;
      else if (c === '\\' && this.s[this.i + 1] === '\n') this.i += 2;
      else if (c === '#') { const e = this.s.indexOf('\n', this.i); this.i = e < 0 ? this.s.length : e; }
      else if (lines && c === '\n') this.newline();
      else return;
    }
  }

  reserved() {
    RESERVED.lastIndex = this.i;
    const m = RESERVED.exec(this.s);
    return m ? m[0] : null;
  }

  expect(word) {
    this.blanks(true);
    if (this.reserved() !== word) fail(`少了 ${word}`);
    this.i += word.length;
  }

  // A list ends at EOF, `)`, `;;` or a closing keyword; the caller checks which one it needed.
  list() {
    return this.nest(() => {
      const out = [];
      for (;;) {
        this.blanks(true);
        const c = this.s[this.i];
        if (c === undefined || c === ')') break;
        if (c === ';') { if (/^;[;&]/.test(this.s.slice(this.i, this.i + 2)) || out.length === 0) break; this.i += 1; continue; }
        if (CLOSING.has(this.reserved())) break;
        const items = [];
        let op = '';
        for (;;) {
          items.push({ op, pipe: this.pipeline() });
          this.blanks();
          const two = this.s.slice(this.i, this.i + 2);
          if (two !== '&&' && two !== '||') break;
          op = two; this.i += 2; this.blanks(true);
        }
        const bg = this.s[this.i] === '&';
        if (bg) this.i += 1;
        else if (this.s[this.i] === ';' && !/[;&]/.test(this.s[this.i + 1] || '')) this.i += 1;
        out.push({ items, bg });
      }
      return out;
    });
  }

  pipeline() {
    const p = { not: false, cmds: [], start: this.i };
    for (;;) {
      const r = this.reserved();
      if (r === '!') { p.not = !p.not; this.i += 1; this.blanks(); }
      else if (r === 'time') { this.i += 4; this.blanks(); while (/^-(?:p|-)\s/.test(this.s.slice(this.i, this.i + 3))) { this.i += 2; this.blanks(); } }
      else break;
    }
    for (;;) {
      p.cmds.push(this.command());
      this.blanks();
      if (this.s[this.i] !== '|' || this.s[this.i + 1] === '|') break;
      this.i += this.s[this.i + 1] === '&' ? 2 : 1;
      this.blanks(true);
    }
    p.src = this.s.slice(p.start, this.i);
    return p;
  }

  command() {
    this.blanks();
    const start = this.i;
    const node = this.nest(() => this.compound() || this.simple());
    if (node.k !== 'simple' && node.k !== 'func') node.redirs = this.redirs();
    node.src = this.s.slice(start, this.i);
    return node;
  }

  redirs() {
    const out = [];
    for (;;) { this.blanks(); const r = this.redir(); if (!r) return out; out.push(r); }
  }

  redir() {
    REDIR.lastIndex = this.i;
    const m = REDIR.exec(this.s);
    if (!m) return null;
    this.i += m[0].length;
    const op = m[0].replace(/^(?:\d+|\{\w+\})/, '');
    this.blanks();
    const start = this.i;
    const word = this.word();
    if (!word) fail('重導向少了檔名');
    const r = { op, word };
    if (op === '<<' || op === '<<-') {
      const raw = this.s.slice(start, this.i);
      this.heredocs.push({ redir: r, dash: op === '<<-', quoted: /['"\\]/.test(raw), tag: raw.replace(/\\([\s\S])/g, '$1').replace(/['"]/g, '') });
      r.body = '';
    }
    return r;
  }

  group(end) {
    const l = this.list();
    this.blanks(true);
    if (end === ')') { if (this.s[this.i] !== ')') fail('括號沒有關'); this.i += 1; } else this.expect(end);
    return l;
  }

  body() { // `do … done`, or the `{ … }` form after a loop head
    this.blanks(true);
    if (this.s[this.i] === ';') { this.i += 1; this.blanks(true); }
    const r = this.reserved();
    if (r === '{') { this.i += 1; return this.group('}'); }
    this.expect('do');
    return this.group('done');
  }

  compound() {
    const at = this.i;
    if (this.s.startsWith('((', at)) {
      const a = this.arith(at + 2);
      if (a) return { k: 'arith', subs: a.subs, text: a.text };
    }
    if (this.s[at] === '(') { this.i += 1; return { k: 'sub', list: this.group(')') }; }
    const r = this.reserved();
    if (!r) return null;
    this.i += r.length;
    if (r === '{') return { k: 'group', list: this.group('}') };
    if (r === 'if') {
      const arms = [];
      let last = null;
      for (;;) {
        const cond = this.group('then');
        const body = this.list();
        arms.push({ cond, body });
        this.blanks(true);
        const n = this.reserved();
        if (n === 'elif') { this.i += 4; continue; }
        if (n === 'else') { this.i += 4; last = this.list(); }
        this.expect('fi');
        return { k: 'if', arms, last };
      }
    }
    if (r === 'while' || r === 'until') {
      const cond = this.group('do');
      return { k: 'loop', cond, body: this.group('done') };
    }
    if (r === 'for' || r === 'select') {
      this.blanks();
      if (this.s.startsWith('((', this.i)) {
        const a = this.arith(this.i + 2) || fail('for (( 沒有關');
        return { k: 'loop', cond: [], subs: a.subs, text: a.text, body: this.body() };
      }
      const m = /^[A-Za-z_]\w*/.exec(this.s.slice(this.i, this.i + 200)) || fail('for 少了變數名');
      this.i += m[0].length;
      this.blanks(true);
      let words = null;
      if (/^in(?=[\s;]|$)/.test(this.s.slice(this.i, this.i + 3))) {
        this.i += 2;
        words = [];
        for (;;) { this.blanks(); const w = this.word(); if (!w) break; words.push(w); }
      }
      return { k: 'loop', cond: [], name: m[0], words, body: this.body() };
    }
    if (r === 'case') {
      this.blanks();
      const word = this.word() || fail('case 少了字');
      this.blanks(true);
      if (!/^in\s/.test(this.s.slice(this.i, this.i + 3))) fail('case 少了 in');
      this.i += 2;
      const arms = [];
      for (;;) {
        this.blanks(true);
        if (this.reserved() === 'esac') { this.i += 4; return { k: 'case', word, arms }; }
        if (this.s[this.i] === '(') this.i += 1;
        for (;;) {
          this.blanks();
          if (!this.word()) fail('看不懂的 case 樣式');
          this.blanks();
          if (this.s[this.i] === '|') { this.i += 1; continue; }
          break;
        }
        if (this.s[this.i] !== ')') fail('看不懂的 case 樣式');
        this.i += 1;
        arms.push(this.list());
        this.blanks(true);
        const e = /^;(?:;&|;|&)/.exec(this.s.slice(this.i, this.i + 3));
        if (e) this.i += e[0].length;
        else if (this.reserved() !== 'esac') fail('case 沒有關');
      }
    }
    if (r === '[[') {
      const e = /\s\]\](?=[\s;&|)]|$)/g;
      e.lastIndex = this.i;
      const m = e.exec(this.s) || fail('[[ 沒有關');
      const text = this.s.slice(this.i, m.index);
      this.i = e.lastIndex;
      return { k: 'arith', subs: findSubstitutions(text).map((t) => parse(t, this.depth)) };
    }
    if (r === 'function') {
      this.blanks();
      const m = /^[^\s(){};&|<>]+/.exec(this.s.slice(this.i, this.i + 200)) || fail('function 少了名字');
      this.i += m[0].length;
      this.blanks();
      if (this.s[this.i] === '(') { this.i += 1; this.blanks(); if (this.s[this.i] !== ')') fail('看不懂的 function'); this.i += 1; }
      this.blanks(true);
      return { k: 'func', name: m[0], body: this.command() };
    }
    if (r === 'coproc') {
      this.blanks();
      const m = /^[A-Za-z_]\w*\s+(?=\{\s)/.exec(this.s.slice(this.i, this.i + 200));
      if (m) this.i += m[0].length;
      return { k: 'sub', list: [{ items: [{ op: '', pipe: { not: false, cmds: [this.command()], src: '' } }], bg: false }] };
    }
    return fail(`看不懂的 ${r}`);
  }

  simple() {
    const node = { k: 'simple', words: [], redirs: [] };
    for (;;) {
      this.blanks();
      const r = this.redir();
      if (r) { node.redirs.push(r); continue; }
      const w = this.word();
      if (!w) {
        const only = node.words.length === 1 && node.words[0];
        if (this.s[this.i] === '(' && only && !node.redirs.length) {
          this.i += 1; this.blanks();
          if (this.s[this.i] !== ')') fail('看不懂的括號');
          this.i += 1; this.blanks(true);
          return { k: 'func', name: only.raw, body: this.command() };
        }
        if (this.s[this.i] === '(') fail('看不懂的括號');
        if (!node.words.length && !node.redirs.length) fail('少了指令');
        return node;
      }
      node.words.push(w);
    }
  }

  // `((` … `))` starting just past the opener; null when it is really `( (` … `) )`.
  arith(from) {
    let d = 2;
    let inner = -1;
    for (let j = from; j < this.s.length; j += 1) {
      const c = this.s[j];
      if (c === '\\') j += 1;
      else if (c === "'") { const e = this.s.indexOf("'", j + 1); if (e < 0) break; j = e; }
      else if (c === '(') d += 1;
      else if (c === ')') {
        d -= 1;
        if (d === 1) inner = j;
        if (d === 0) {
          if (inner !== j - 1) return null;
          this.i = j + 1;
          const text = this.s.slice(from, inner);
          return { text, subs: findSubstitutions(text).map((t) => parse(t, this.depth)) };
        }
      }
    }
    return fail('(( 沒有關');
  }

  word() {
    const parts = [];
    const start = this.i;
    const s = this.s;
    let lit = '';
    const flush = () => { if (lit) { parts.push({ t: 'lit', v: lit }); lit = ''; } };
    for (;;) {
      const c = s[this.i];
      if (c === undefined || /[\s;&|)]/.test(c)) break;
      if ((c === '<' || c === '>') && s[this.i + 1] === '(') {
        flush(); this.i += 2;
        parts.push({ t: 'proc', list: this.nest(() => this.group(')')) });
        continue;
      }
      if (c === '<' || c === '>') break;
      if (c === '(') {
        if (parts.length || !/^[A-Za-z_]\w*(?:\[[\s\S]*\])?\+?=$/.test(lit)) {
          if (parts.length === 0 && (lit === '' || /^[\w.:-]+$/.test(lit))) break; // `name (` / `name()`: the caller decides
          fail('看不懂的括號');
        }
        flush(); this.i += 1;
        const words = [];
        for (;;) { this.blanks(true); const w = this.word(); if (!w) break; words.push(w); }
        if (s[this.i] !== ')') fail('陣列沒有關');
        this.i += 1;
        parts.push({ t: 'array', words });
        continue;
      }
      if (c === '\\') {
        if (s[this.i + 1] !== '\n') { flush(); parts.push({ t: 'lit', q: true, v: s[this.i + 1] || '\\' }); }
        this.i += 2;
        continue;
      }
      if (c === "'") {
        const e = s.indexOf("'", this.i + 1);
        if (e < 0) fail('引號沒有關');
        flush(); parts.push({ t: 'lit', q: true, v: s.slice(this.i + 1, e) });
        this.i = e + 1;
        continue;
      }
      if (c === '"') { flush(); this.i += 1; parts.push({ t: 'lit', q: true, v: '' }, ...this.dq(false)); continue; }
      if (c === '`' || c === '$') {
        const p = this.dollar(false);
        if (p) { flush(); parts.push(p); continue; }
      }
      lit += c;
      this.i += 1;
    }
    flush();
    return parts.length ? { parts, raw: s.slice(start, this.i) } : null;
  }

  dq(whole) { // the inside of "…" (whole = a heredoc body: ends at EOF)
    const parts = [];
    let lit = '';
    const flush = () => { if (lit) { parts.push({ t: 'lit', q: true, v: lit }); lit = ''; } };
    for (;;) {
      const c = this.s[this.i];
      if (c === undefined) { if (whole) break; fail('引號沒有關'); }
      if (c === '"' && !whole) { this.i += 1; break; }
      if (c === '\\') {
        const n = this.s[this.i + 1];
        if (n === undefined || !'$`\\"\n'.includes(n) || (whole && n === '"')) { lit += c; this.i += 1; continue; }
        if (n !== '\n') lit += n;
        this.i += 2;
        continue;
      }
      if (c === '`' || c === '$') {
        const p = this.dollar(true);
        if (p) { flush(); parts.push(p); continue; }
      }
      lit += c;
      this.i += 1;
    }
    flush();
    return parts;
  }

  dollar(q) {
    const s = this.s;
    const at = this.i;
    if (s[at] === '`') {
      let j = at + 1;
      while (j < s.length && s[j] !== '`') j += s[j] === '\\' ? 2 : 1;
      if (j >= s.length) fail('反引號沒有關');
      this.i = j + 1;
      return { t: 'sub', q, list: parse(s.slice(at + 1, j).replace(/\\([`$\\])/g, '$1'), this.depth) };
    }
    if (s.startsWith('$((', at)) {
      const a = this.arith(at + 3);
      if (a) return { t: 'arith', subs: a.subs, text: a.text };
    }
    if (s[at + 1] === '(') { this.i = at + 2; return { t: 'sub', q, list: this.nest(() => this.group(')')) }; }
    if (s[at + 1] === '{') return this.brace(q);
    if (!q && s[at + 1] === "'") {
      let j = at + 2;
      let v = '';
      const esc = { n: '\n', t: '\t', r: '\r' };
      for (; j < s.length && s[j] !== "'"; j += 1) {
        if (s[j] !== '\\') { v += s[j]; continue; }
        j += 1;
        if (/[xuUc0-7]/.test(s[j] || '')) v += U; // a character given by number: not read here
        else v += esc[s[j]] || s[j] || '';
      }
      if (j >= s.length) fail('引號沒有關');
      this.i = j + 1;
      return { t: 'lit', q: true, v };
    }
    if (!q && s[at + 1] === '"') { this.i += 1; return { t: 'lit', q: true, v: '' }; }
    const m = /^\$([A-Za-z_]\w*|[0-9@*#?$!-])/.exec(s.slice(at, at + 200));
    if (!m) return null;
    this.i += m[0].length;
    return { t: 'var', q, name: m[1] };
  }

  brace(q) { // ${…}
    const s = this.s;
    const from = this.i + 2;
    let d = 1;
    let j = from;
    for (; j < s.length; j += 1) {
      const c = s[j];
      if (c === '\\') j += 1;
      else if (c === "'" && !q) { const e = s.indexOf("'", j + 1); if (e < 0) break; j = e; }
      else if (c === '$' && s[j + 1] === '{') { d += 1; j += 1; }
      else if (c === '}') { d -= 1; if (d === 0) break; }
    }
    if (j >= s.length || d) fail('${ 沒有關');
    const body = s.slice(from, j);
    this.i = j + 1;
    const plain = /^([A-Za-z_]\w*|\d+|[@*#?$!-])$/.exec(body);
    if (plain) return { t: 'var', q, name: plain[1] };
    const must = /^([A-Za-z_]\w*|\d+):\?([^$`]*)$/.exec(body);
    if (must) return { t: 'var', q, name: must[1], must: true };
    if (/^#[A-Za-z_]\w*$/.test(body)) return { t: 'arith', subs: [] };
    const set = /^([A-Za-z_]\w*):?=/.exec(body);
    return { t: 'param', q, sets: set && set[1], subs: findSubstitutions(body).map((t) => parse(t, this.depth)) };
  }
}

function parse(text, depth = 0) {
  const p = new Parser(text);
  p.depth = depth + 1;
  const l = p.list();
  // A `)` nothing opened stops every shell: only the part before it could run, and that part has been read in full.
  const strayClose = p.s[p.i] === ')' && !mayDelete(p.s.slice(p.i));
  if (p.i < p.s.length && !strayClose) fail(`看不懂 ${text.slice(p.i, p.i + 20)}`);
  return l;
}

const SOURCES = /(?:^|[\s;&|(])(?:eval|source|\.)\s/;
const BARE_NAMES = /(?<![\w${])[A-Za-z_]\w*/g;
// A command that sets a variable whose name comes from another value.
const INDIRECT = /\bprintf\s+-v\s*\S*[$`]|\b(?:read|mapfile|readarray|declare|typeset|local|export|readonly|unset|getopts|let)\b[^\n;]*?\s[^\s=]*[$`]|\(\([^\n]*\$/;

// ---- State of one shell while the command is walked ----
class State {
  constructor(cwd, params = null) {
    this.vars = new Map(); // name -> possible values; a missing name is unknown
    this.cwd = cwd; // possible directories, or null when unknown
    this.errexit = false; // `set -e` is on
    this.homeChanged = false; // HOME was changed before this point
    this.noErr = false; // inside a condition or a non-last `&&` member, where `set -e` does nothing
    this.params = params; // $0, $1 …
    this.traps = []; // trap bodies set in this shell; shared with its clones
  }

  clone() {
    const c = new State(this.cwd, this.params);
    c.vars = new Map(this.vars);
    c.errexit = this.errexit;
    c.noErr = this.noErr;
    c.traps = this.traps;
    c.homeChanged = this.homeChanged;
    return c;
  }

  // A name set or dropped here is no longer what an earlier trap saw.
  mark(name) { for (const t of this.traps) t.changed.add(name); }

  set(name, v) { this.vars.set(name, v); this.mark(name); }

  drop(name) { this.vars.delete(name); this.mark(name); }

  // text: the function bodies that ran, when that is all that ran; only names they mention bare can have changed, and
  // the caller's own $1 … cannot.
  forget(text) {
    this.errexit = false;
    const names = text === undefined || SOURCES.test(text) || INDIRECT.test(text) ? null : text.match(BARE_NAMES) || [];
    if (text === undefined) this.params = null;
    if (names) names.forEach((n) => this.drop(n));
    else { this.vars.clear(); for (const t of this.traps) t.all = true; }
    if (!names || /\b(?:cd|pushd|popd)\b/.test(text)) { this.cwd = null; this.mark(CWD); }
  }

  // A new shell started from this one.
  child(params = null) { const c = new State(this.cwd, params); c.homeChanged = this.homeChanged; return c; }

  become(o) { this.homeChanged = o.homeChanged; this.vars = o.vars; this.cwd = o.cwd; this.errexit = o.errexit; this.params = o.params; }
}
const same = (a, b) => a === b || (!!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]));
const union = (a, b) => { if (!a || !b) return null; const u = [...new Set([...a, ...b])]; return u.length > 8 ? null : u; };
// Either of two states may hold: a variable is known only when both agree on it.
function merge(a, b) {
  const c = a.clone();
  for (const [k, v] of a.vars) {
    const w = b.vars.get(k);
    if (same(v, w)) continue;
    if (w && same(v.map((x) => x.replaceAll(S, M)), w.map((x) => x.replaceAll(S, M)))) c.vars.set(k, v.map((x) => x.replaceAll(S, M)));
    else c.vars.delete(k);
  }
  c.cwd = union(a.cwd, b.cwd);
  c.errexit = a.errexit && b.errexit;
  c.homeChanged = a.homeChanged || b.homeChanged;
  if (!same(a.params, b.params)) c.params = null;
  return c;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const RETAIN = new Set([...SHELLS, 'xargs', 'parallel', 'find', 'eval', 'env', 'node']);
const SHELL_VALUE_FLAGS = new Set(['--rcfile', '--init-file', '-O', '+O', '-o', '+o']);
const XARGS_VALUE_FLAGS = new Set(['-I', '-J', '-L', '-n', '-P', '-s', '-a', '-d', '-E', '-R', '-S', '-j', '-N',
  '--arg-file', '--delimiter', '--max-args', '--max-lines', '--max-procs', '--max-chars', '--process-slot-var', '--jobs']);
const FIND_VALUE_PREDS = /^-(?:i?name|i?path|i?wholename|i?regex|i?lname|samefile|[ac]?newer|newer[a-zA-Z]{2}|x?type|perm|user|group|uid|gid|links|size|inum|mindepth|maxdepth|printf|fprint0?|fls|fstype|[acm]time|[acm]min|used|regextype)$/;
const INTERPRETER = /^(?:python[0-9.]*|perl|ruby|node)$/;
const SHELL_CALL = /(?:os\.(?:system|popen)|subprocess\.(?:run|call|Popen|check_call|check_output|getoutput)|child_process\.(?:exec|execSync|spawn)|\b(?:system|execSync))\(\s*(?:'([^']*)'|"((?:\\.|[^"\\])*)")/g;
const ASSIGN = /^([A-Za-z_]\w*)(\[[\s\S]*?\])?(\+?)=/;
const MENTIONS_RM = /(?:^|[^\w.-])rm(?![\w.-])/;

class Walker {
  constructor(cmd, opts) {
    this.hits = [];
    this.home = opts.homedir;
    this.homes = opts.homes;
    // Once HOME is changed, ~ and $HOME no longer name the directory the guard knows. That holds from the change on
    // (State.homeChanged). In a loop, a function or a trap the order is not certain: `touched` is set, and the command is
    // walked again with HOME unknown from the start.
    this.homeTouched = !!opts.homeTouched;
    this.touched = false;
    this.loose = 0; // inside a loop, function or trap
    this.ifsTouched = /(?<![\w${])IFS=/.test(cmd) && !/^[^;&|\n]*\bIFS=\S*\s+read\b/.test(cmd.slice(cmd.search(/(?<![\w${])IFS=/)));
    this.funcs = new Map(); // name -> every body it was given
    this.deferred = new Map(); // function name -> what its body would be refused for with nothing known about the call
    this.called = new Set(); // functions called by name
    this.blind = new Set(); // functions something unread may have called
    this.calls = 0;
    this.trialCalls = 0; // calls followed while only looking at definitions; a separate allowance
    this.callDepth = 0;
    this.files = new Map(); // script file written by this command -> its text (null = not readable)
    this.homeValued = new Set(); // variables given a home / root value somewhere
    this.wrap = 0;
    this.scripts = 0;
    this.funcText = '';
    this.pending = [];
  }

  touch(name, st) {
    if (name !== 'HOME') return;
    if (this.loose) this.touched = true;
    st.homeChanged = true;
    st.mark('HOME');
  }

  unordered(fn) { this.loose += 1; try { return fn(); } finally { this.loose -= 1; } }

  walk(list, st) {
    this.list(list, st);
    this.lateTraps();
    for (const [name, hits] of this.deferred) if (this.blind.has(name) && !this.called.has(name)) this.hits.push(...hits);
  }

  lateTraps() { for (const t of this.pending) if (t.all || t.changed.size) this.atTrap(t); }

  // Something this guard cannot read runs here and may call any function known so far.
  unread() { if (!this.defining) for (const n of this.funcs.keys()) this.blind.add(n); }

  // A body on its own: home and root are refused at once, the rest waits for the calls.
  define(name, body, st) {
    const inner = new State(null);
    inner.homeChanged = st.homeChanged;
    inner.noErr = true;
    const was = [this.hits, this.pending, this.defining];
    [this.hits, this.pending, this.defining] = [[], [], true];
    this.unordered(() => this.command(body, inner, null));
    this.lateTraps();
    const found = this.hits;
    [this.hits, this.pending, this.defining] = was;
    this.hits.push(...found.filter((h) => h.rule === 'rm-home-root'));
    this.deferred.set(name, [...(this.deferred.get(name) || []), ...found.filter((h) => h.rule !== 'rm-home-root')]);
  }

  // Judge a trap body with the values it was set under, less whatever changed since.
  atTrap(t) {
    const was = this.wrap;
    this.wrap = t.wrap;
    const st = t.st.clone();
    st.traps = [];
    if (t.all) st.forget();
    for (const n of t.changed) { if (n === CWD) st.cwd = null; else st.vars.delete(n); }
    if (t.changed.has('HOME')) st.homeChanged = true;
    this.unordered(() => this.script(t.texts, st, t.src));
    this.wrap = was;
  }

  wrapped(fn) { this.wrap += 1; try { return fn(); } finally { this.wrap -= 1; } }

  // ---- words ----
  // One word -> [{ alts, raw }]: `alts` = possible values. Unquoted values split on blanks.
  word(w, st, assign = false) {
    // "$@" or $* alone is one word per argument.
    const solid = w.parts.filter((p) => p.t !== 'lit' || p.v !== '');
    const only = solid.length === 1 && solid[0].t === 'var' && solid[0];
    if (only && !assign && st.params && st.params.length > 1 && (only.name === '@' || (only.name === '*' && !only.q))) return st.params.slice(1).map((alts) => ({ raw: w.raw, alts }));
    let fields = [['']];
    const add = (vals) => {
      const last = fields[fields.length - 1];
      const out = new Set();
      for (const a of last) for (const b of vals) { out.add(a + b); if (out.size > MAX_ALTS) { fields[fields.length - 1] = [U]; return; } }
      fields[fields.length - 1] = [...out];
    };
    let first = true;
    for (const p of w.parts) {
      if (p.t === 'lit') {
        add([p.q ? p.v : p.v.replace(assign ? /~/g : /[*?[{},~]/g, (c) => LIVE[c])]);
        if (first && !p.q && w.parts[1] && /^~[^/]*$/.test(p.v)) fields = [[T]];
      } else if (p.t === 'array') {
        for (const x of p.words) this.word(x, st);
        add([U]);
      } else if (p.t === 'arith') { this.subs(p.subs, st); this.arithmetic(p.text, st); add(['0']); }
      else if (p.t === 'proc') { this.list(p.list, st.clone()); add(['/dev/fd/0']); }
      else if (p.t === 'param') { this.subs(p.subs, st); if (p.sets) { this.touch(p.sets, st); st.drop(p.sets); } add([U]); }
      else if (p.t === 'sub') {
        this.list(p.list, st.clone());
        add([this.isMktemp(p.list) ? M : U]);
      } else {
        const vals = this.value(p, st);
        if (p.q || assign) { add(vals); } else {
          const live = vals.map((v) => v.replace(/[*?[]/g, (c) => LIVE[c]));
          if (this.ifsTouched) add([U]);
          else if (live.length === 1 && /\s/.test(live[0])) {
            const bits = live[0].split(/\s+/);
            add([bits[0]]);
            for (const b of bits.slice(1)) fields.push([b]);
          } else add(live.flatMap((v) => (/\s/.test(v) ? v.split(/\s+/).filter(Boolean) : [v])));
        }
      }
      first = false;
    }
    return fields.map((alts) => ({ raw: w.raw, alts: alts.flatMap((v) => (assign ? [v] : expandBraces(v))).map((v) => this.tilde(v, st)) }));
  }

  homeUnknown(st) { return this.homeTouched || st.homeChanged; }

  tilde(v, st) {
    return v.replace(/^((?:[A-Za-z_]\w*=)?)\uE006([^/]*)/, (_, pre, name) => pre + (name || this.homeUnknown(st) ? T : this.home))
      .replace(/\uE006/g, '~');
  }

  value(p, st) {
    const n = p.name;
    let v;
    if (/^[#?$]$/.test(n)) return ['0'];
    if (n === 'HOME' && this.homeUnknown(st)) return [T]; // whatever value it was given
    if (st.vars.has(n)) v = st.vars.get(n).map((x) => (x === '' ? U : x));
    else if (/^\d+$/.test(n) && st.params) v = (st.params[Number(n)] || [U]).map((x) => (x === '' ? U : x));
    else if (n === '*' && st.params && st.params.length > 1 && st.params.every((a) => a.length === 1)) v = [st.params.slice(1).map((a) => a[0]).join(' ')];
    else if (/^[@*]$/.test(n) && st.params) v = st.params.length > 1 ? st.params.slice(1).flat() : [U];
    else if (n === 'HOME') v = [this.home];
    else if (n === 'PWD' && p.must && st.cwd) v = st.cwd;
    else v = [U];
    if (!p.must) return v;
    // ${X:?} stops on an empty value, so what is left is not empty. The variable is still refused when this command
    // gives it a home or root value somewhere.
    return v.map((x) => (x !== U && x !== M ? x : this.homeValued.has(n) ? T : G));
  }

  // Names an arithmetic expression assigns (X=1, X+=1, X++) hold a value this guard does not work out.
  arithmetic(text, st) {
    if (!text) return;
    const known = text.replace(/\$\{?(\w+)\}?/g, (_, n) => { const v = st.vars.get(n); return v && v.length === 1 && /^\w+$/.test(v[0]) ? v[0] : '\uE010'; });
    if (/\uE010\s*(?:\+\+|--|(?:[-+*/%&|^]|<<|>>)?=(?!=))/.test(known)) st.forget(); // assigns a name it takes from another value
    for (const m of known.matchAll(/(?:\+\+|--)\s*([A-Za-z_]\w*)|([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*(?:\+\+|--|(?:[-+*/%&|^]|<<|>>)?=(?!=))/g)) {
      this.touch(m[1] || m[2], st);
      st.set(m[1] || m[2], [U]);
    }
  }

  subs(lists, st) { for (const l of lists) this.list(l, st.clone()); }

  // $(mktemp …) with plain options and no pipe: the output is one fresh path, or empty with a failing status.
  isMktemp(list) {
    if (this.funcs.has('mktemp') || list.length !== 1 || list[0].bg || list[0].items.length !== 1) return false;
    const p = list[0].items[0].pipe;
    if (p.not || p.cmds.length !== 1 || p.cmds[0].k !== 'simple') return false;
    const words = p.cmds[0].words;
    if (!words.length || !/^(?:\/usr)?(?:\/bin\/)?mktemp$/.test(words[0].raw)) return false;
    return words.slice(1).every((w) => w.parts.every((x) => x.t === 'lit' || x.t === 'var' || x.t === 'param')
      && (!w.raw.startsWith('-') || /^(?:-[dqu]*[tp]?|--directory|--quiet|--dry-run|--tmpdir(?:=.*)?|--suffix=.*|-p.+)$/s.test(w.raw)));
  }

  // ---- lists ----
  list(list, st) {
    for (const { items, bg } of list) {
      const target = bg ? st.clone() : st;
      this.andOr(items, target);
    }
  }

  andOr(items, st) {
    if (items.length === 1) {
      const r = this.pipeline(items[0].pipe, st);
      if (!st.errexit || st.noErr) this.unsure(st, r);
      return;
    }
    const outer = st.noErr;
    let cur = st.clone(); // the state when everything so far succeeded
    let any = null; // every state the list can leave behind
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].op === '||') cur = any.clone();
      cur.noErr = outer || i < items.length - 1;
      const r = this.pipeline(items[i].pipe, cur);
      const may = cur.clone();
      this.unsure(may, r);
      any = any ? merge(any, may) : may;
      if (items.slice(0, i + 1).some((x) => x.op === '||')) cur = any.clone();
    }
    st.become(any);
  }

  // The command may have failed: mktemp left an empty value, cd left the old directory.
  unsure(st, r) {
    if (r && r.mk) st.vars.set(r.mk, st.vars.get(r.mk).map((v) => v.replaceAll(S, M)));
    if (r && r.from !== undefined) st.cwd = union(st.cwd, r.from);
  }

  pipeline(p, st) {
    if (p.cmds.length === 1) {
      const quiet = st.noErr;
      if (p.not) st.noErr = true;
      const r = this.command(p.cmds[0], st, null);
      st.noErr = quiet;
      if (p.not) { this.unsure(st, r); return null; }
      return r;
    }
    let stdin = null;
    let after = st.clone();
    let seen = '';
    for (const c of p.cmds) {
      const own = st.clone();
      const r = this.command(c, own, stdin) || {};
      after = merge(after, own); // zsh runs the last member in this shell
      seen += ` ${c.src}`;
      stdin = { text: r.out === undefined ? null : r.out, roots: r.roots || null, wide: !!r.wide, mentions: MENTIONS_RM.test(seen) };
    }
    after.noErr = st.noErr;
    st.become(after);
    return null;
  }

  redirect(redirs, st) {
    let stdin = null;
    const outs = [];
    for (const r of redirs) {
      if (r.body !== undefined) stdin = { text: r.parts ? this.word({ parts: r.parts, raw: '' }, st, true)[0].alts : [r.body], roots: null };
      else {
        const f = this.word(r.word, st)[0].alts;
        if (r.op === '<<<') stdin = { text: f, roots: null };
        else if (r.op === '<') stdin = { text: null, roots: null, file: f };
        else if (r.op.includes('>') && f.length === 1) outs.push(scriptKey(f[0]));
      }
    }
    return { stdin, outs };
  }

  command(c, st, piped) {
    if (c.k === 'simple') return this.simple(c, st, piped);
    if (c.k === 'func') {
      const name = toText(c.name);
      const bodies = this.funcs.get(name) || [];
      if (bodies.includes(c.body)) return null;
      this.funcs.set(name, [...bodies, c.body]);
      this.funcText += `\n${c.src}`;
      this.define(name, c.body, st);
      return null;
    }
    this.redirect(c.redirs, st);
    if (c.k === 'arith') { this.subs(c.subs, st); this.arithmetic(c.text, st); }
    else if (c.k === 'sub') this.list(c.list, st.clone());
    else if (c.k === 'group') this.list(c.list, st);
    else if (c.k === 'if') {
      let out = null;
      const cur = st.clone();
      for (const a of c.arms) {
        cur.noErr = true;
        this.list(a.cond, cur);
        cur.noErr = st.noErr;
        const b = cur.clone();
        this.list(a.body, b);
        out = out ? merge(out, b) : b;
      }
      if (c.last) this.list(c.last, cur);
      st.become(merge(out, cur));
    } else if (c.k === 'case') {
      this.word(c.word, st);
      let out = st.clone();
      for (const a of c.arms) { const b = st.clone(); this.list(a, b); out = merge(out, b); }
      st.become(out);
    } else if (c.k === 'loop') this.loop(c, st);
    return null;
  }

  // The body may run any number of times: names it mentions bare (assigned, read, unset) are unknown when it starts.
  loop(c, st) {
    const values = c.words ? c.words.flatMap((w) => this.word(w, st)).flatMap((f) => f.alts) : c.name && st.params && st.params.slice(1).flat(); // `for x; do` reads "$@"
    if (c.subs) this.subs(c.subs, st);
    if (SOURCES.test(c.src)) st.forget();
    else if (this.funcs.size) st.forget(this.funcText);
    for (const m of c.src.matchAll(BARE_NAMES)) st.drop(m[0]);
    if (c.name) this.unordered(() => this.touch(c.name, st));
    if (/\b(?:cd|pushd|popd)\b/.test(c.src)) { st.cwd = null; st.mark(CWD); }
    if (/\bset\b/.test(c.src)) { st.errexit = false; st.params = null; }
    if (/\bshift\b/.test(c.src)) st.params = null;
    const run = st.clone();
    if (c.name && values && values.length) {
      run.set(c.name, values.length > MAX_ALTS ? [U] : values);
      if (values.some((v) => this.isHome(v, st))) this.homeValued.add(c.name);
    }
    if (c.text) this.unordered(() => this.arithmetic(c.text, run));
    this.wrapped(() => this.unordered(() => {
      run.noErr = true;
      this.list(c.cond, run);
      run.noErr = st.noErr;
      this.list(c.body, run);
    }));
    st.become(merge(st, run));
  }

  isHome(v, st) { return v !== '' && !!(this.judge(v, st.cwd) || {}).home; }

  assign(name, sub, plus, vals, st) {
    this.touch(name, st);
    let v = vals;
    if (sub) v = [U];
    else if (plus) v = (st.vars.get(name) || [U]).flatMap((a) => vals.map((b) => a + b));
    if (v.length > MAX_ALTS) v = [U];
    if (v.some((x) => this.isHome(x, st))) this.homeValued.add(name);
    st.set(name, v);
  }

  // ---- one simple command ----
  simple(c, st, piped) {
    const io = this.redirect(c.redirs, st);
    const stdin = io.stdin || piped;
    let k = 0;
    const sets = [];
    for (; k < c.words.length; k += 1) {
      const lead = c.words[k].parts[0];
      const m = lead.t === 'lit' && !lead.q && ASSIGN.exec(lead.v);
      if (!m) break;
      const parts = [...(lead.v.length > m[0].length ? [{ t: 'lit', v: lead.v.slice(m[0].length) }] : []), ...c.words[k].parts.slice(1)];
      this.touch(m[1], st); // also as a prefix of one command
      sets.push({ m, parts, vals: parts.length ? this.word({ parts, raw: c.words[k].raw }, st, true)[0].alts : [''] });
    }
    if (k === c.words.length) {
      for (const { m, vals } of sets) this.assign(m[1], m[2], m[3], vals, st);
      // Only a lone `X=$(mktemp …)` hands mktemp's own exit status to the `&&` / `set -e` that follows.
      const one = sets.length === 1 && !sets[0].m[2] && !sets[0].m[3] && sets[0];
      if (one && one.parts.filter((p) => p.t !== 'lit' && p.t !== 'var').length === 1 && one.vals.every((v) => v.includes(M))) {
        st.vars.set(one.m[1], one.vals.map((v) => v.replace(M, S)));
        return { mk: one.m[1] };
      }
      return null;
    }
    const words = c.words.slice(k).flatMap((w) => this.word(w, st)).filter((f) => f.raw !== '' && (f.alts.length > 1 || f.alts[0] !== '' || /['"]/.test(f.raw)));
    if (!words.length) return null;
    // X=… f: the function sees that value; what X is afterwards is not worked out.
    const own = sets.length && this.funcs.size ? st.clone() : st;
    if (own !== st) for (const { m, vals } of sets) this.assign(m[1], m[2], m[3], vals, own);
    const r = this.run(words, own, stdin, c.src) || {};
    if (own !== st) { st.become(own); for (const { m } of sets) st.drop(m[1]); }
    for (const f of io.outs) this.files.set(f, r.out === undefined ? null : r.out);
    return r;
  }

  // Strip sudo / env / timeout / nice … and return the words from the real command on.
  unwrap(words, st, depth = 0) {
    if (depth > 5 || !words.length) return null;
    const strs = words.map((f) => (f.alts.length === 1 ? toText(f.alts[0]) : U));
    const pos = commandPosition('', { words: strs, retain: RETAIN, decode: true });
    if (!pos.head) return null;
    const at = words.length - pos.rest.length - 1;
    if (strs.slice(0, at).some((a) => /^HOME\+?=/.test(a))) this.touch('HOME', st); // sudo HOME=…, or split by env -S
    if (at > 0 && /(?:^|\/)sudo$/.test(strs[0]) && strs.slice(1, at).some((a) => /^(?:-D|--chdir)/.test(a))) st.cwd = null;
    const base = path.posix.basename(pos.head);
    if (base === 'busybox') return this.unwrap(words.slice(at + 1), st, depth + 1);
    if (base !== 'env') return { base, head: pos.head, field: words[at], args: words.slice(at + 1), strs: strs.slice(at + 1) };
    for (let i = at + 1; i < words.length; i += 1) {
      const a = strs[i];
      if (a === '-C' || a.startsWith('--chdir')) st.cwd = null;
      if (/^HOME\+?=/.test(a)) this.touch('HOME', st);
      // env -i / -u HOME: gone for the command env starts, unchanged for the rest
      if (/^-(?:[a-z0]*i[a-z0]*)?$|^--ignore-e|^(?:-u|--unset=)HOME$/.test(a) || (/^(?:-[a-z0]*u|--unset)$/.test(a) && strs[i + 1] === 'HOME')) st.homeGone = true;
      if (/^-[i0v]+u$/.test(a) || a === '-u' || a === '--unset' || a === '-C' || a === '--chdir') { i += 1; continue; }
      if (a === '-S' || a === '--split-string') {
        const split = (strs[i + 1] || '').split(/\s+/).filter(Boolean).map((v) => ({ raw: v, alts: [v.replace(/['"]/g, '')] }));
        return this.unwrap([...split, ...words.slice(i + 2)], st, depth + 1);
      }
      if (a.startsWith('-') || ASSIGN.test(a)) continue;
      return this.unwrap(words.slice(i), st, depth + 1);
    }
    return null;
  }

  run(words, st, stdin, src) {
    const own = st.clone();
    const u = this.unwrap(words, own);
    if (!u) return null;
    const { base, args, strs } = u;
    if (own.homeChanged && !st.homeChanged) this.touch('HOME', st); // env HOME=…
    if (own.cwd !== st.cwd || own.homeGone) { // env -C, env -i: only this command is affected
      if (own.homeGone) own.homeChanged = true;
      own.homeGone = false;
      return this.run([u.field, ...args], own, stdin, src);
    }
    // `command f`, `sudo f` and the like do not reach a function.
    if (this.funcs.has(u.head) && (u.field === words[0] || strs.length === words.length - 2 && words[0].raw === 'time')) { this.call(u.head, args, st, stdin); return null; }
    if (this.files.has(scriptKey(u.head))) return this.script(this.files.get(scriptKey(u.head)), st.child([[u.head], ...args.map((f) => f.alts)]), src);
    if (base === 'rm') return this.rm(args, st, src, false);
    if (/[\uE010-\uE015]/.test(u.head)) { // the command name is not known: judge it as the delete its flags fit
      if (!u.head.includes('/')) this.unread();
      if (strs.some((a) => /^-(?:delete|exec|execdir|ok|okdir)$/.test(a))) return this.find(args, strs, st, src);
      if (strs.some((a) => /^-[dfiIrRv]*[rR][dfiIrRv]*$/.test(a) || (a.length > 2 && '--recursive'.startsWith(a)))) return this.rm(args, st, src, false);
    }
    if (SHELLS.has(base)) return this.shell(args, strs, st, stdin, src);
    if (base === 'eval') {
      const whole = args.length === 0 ? [''] : args.some((f) => f.alts.length > 1) ? null : [args.map((f) => f.alts[0]).join(' ')];
      if (!whole) this.unread();
      this.script(whole, st, src);
      if (!whole || unknown(whole[0]) || whole[0].includes(G)) st.forget();
      return null;
    }
    if (base === 'source' || base === '.') {
      const key = args.length ? scriptKey(args[0].alts[0]) : '';
      if (this.files.get(key)) this.script(this.files.get(key), st, src);
      else { this.unread(); if (this.files.has(key)) this.script(null, st, src); }
      st.forget();
      return null;
    }
    if (base === 'xargs' || base === 'parallel') return this.xargs(base, args, strs, st, stdin, src);
    if (base === 'find') return this.find(args, strs, st, src);
    if (INTERPRETER.test(base)) {
      const at = strs.findIndex((a) => /^-[a-zA-Z]*[ce]$/.test(a));
      if (at >= 0) for (const m of (strs[at + 1] || '').matchAll(SHELL_CALL)) this.script([m[1] !== undefined ? m[1] : m[2]], st.child(), src);
      return null;
    }
    return this.builtin(base, args, strs, st, stdin, src);
  }

  // A function call: its bodies, with the call's arguments as $1, $@ and the variables as they are here.
  call(name, args, st, stdin) {
    if (this.defining) { if (this.callDepth >= MAX_SCRIPT || (this.trialCalls += 1) > MAX_CALLS) return; } else this.called.add(name);
    if (this.calls > MAX_CALLS) return;
    if (!this.defining && (this.callDepth >= MAX_SCRIPT || (this.calls += 1) > MAX_CALLS)) {
      this.calls = MAX_CALLS + 1;
      if (mayDelete(this.funcText)) this.hit('rm-wrapped', name, '函式互相呼叫太多層，看不出最後會刪什麼');
      return;
    }
    this.callDepth += 1;
    const traps = [];
    for (const body of this.funcs.get(name)) {
      const inner = st.clone();
      inner.params = [[name], ...args.map((f) => f.alts)];
      inner.traps = [];
      inner.noErr = true;
      this.unordered(() => this.command(body, inner, stdin));
      traps.push(...inner.traps);
    }
    this.callDepth -= 1;
    st.forget(this.funcText);
    st.traps.push(...traps); // a trap set in a function belongs to the whole shell
  }

  builtin(base, args, strs, st, stdin, src) {
    if (base === 'cd' || base === 'pushd' || base === 'popd') {
      const from = st.cwd;
      st.mark(CWD);
      const to = args.filter((f, i) => !/^-[LPe@]+$|^--$/.test(strs[i]));
      if (base === 'popd' || (base === 'pushd' && !to.length)) st.cwd = null;
      else if (!to.length) st.cwd = this.homeUnknown(st) ? null : [this.home];
      else if (to[0].alts.some((v) => unknown(v) || v === '-' || /[\uE000-\uE002]/.test(v))) st.cwd = null;
      else {
        const next = [];
        for (const v of to[0].alts) {
          const link = procLink(v);
          if (link && !link.root && !from) { st.cwd = null; return { from }; }
          if (link) next.push(...(link.root ? [''] : from).map((d) => `${d}/${link.rest}`));
          else if (/^[/\uE011\uE013]/.test(v)) next.push(v);
          else if (from) next.push(...from.map((d) => `${d}/${v}`));
          else { st.cwd = null; return { from }; }
        }
        st.cwd = next.length > 8 ? null : next;
      }
      return { from };
    }
    if (['export', 'declare', 'typeset', 'local', 'readonly'].includes(base)) {
      const ref = strs.some((a) => /^-[a-zA-Z]*n/.test(a));
      if (strs.some((a) => /^-[a-zA-Z]*f/.test(a)) && !this.defining) for (const a of strs) if (this.funcs.has(a)) this.blind.add(a); // handed to other shells
      if (strs.includes('HOME') && (ref || !/^(?:export|readonly)$/.test(base))) this.touch('HOME', st); // a new empty one, or not exported
      if (ref && strs.some((a) => /=HOME$/.test(a))) this.touch('HOME', st); // a second name for it
      if (ref && base !== 'export') { st.forget(); return null; }
      for (const f of args) {
        const m = ASSIGN.exec(toText(f.alts[0]));
        if (m) this.assign(m[1], m[2], m[3], f.alts.length === 1 ? [toText(f.alts[0]).slice(m[0].length)] : [U], st);
        else if (base !== 'export' && base !== 'readonly') st.drop(toText(f.alts[0]));
      }
      return null;
    }
    if (base === 'let') { for (const f of args) for (const v of f.alts) this.arithmetic(toText(v), st); return null; }
    if (['unset', 'read', 'mapfile', 'readarray', 'getopts'].includes(base) || (base === 'printf' && /^-v/.test(strs[0] || ''))) {
      if (args.some((f) => f.alts.some((v) => /^(?:-[a-zA-Z]+)?HOME(?:\[.*|[-+*/%]?=.*)?$/s.test(toText(v))))) this.touch('HOME', st);
      for (const a of strs) for (const m of a.replace(/^-v/, '').matchAll(/[A-Za-z_]\w*/g)) st.drop(m[0]);
      if (strs.some(unknown)) st.forget();
      return null;
    }
    if (base === 'set') {
      for (let i = 0; i < strs.length; i += 1) {
        const a = strs[i];
        if (!/^[-+][a-zA-Z]+$/.test(a)) { st.params = null; break; }
        if (/^-[a-zA-Z]*e/.test(a)) st.errexit = true;
        if (/^\+[a-zA-Z]*e/.test(a)) st.errexit = false;
        if (/o$/.test(a)) { i += 1; if (strs[i] === 'errexit') st.errexit = a[0] === '-'; }
      }
      return null;
    }
    if (base === 'shift') { st.params = st.params && /^\d*$/.test(strs[0] || '') ? [st.params[0], ...st.params.slice(1 + Number(strs[0] || 1))] : null; return null; }
    if (base === 'trap') { // runs later, often at exit
      const a = strs[0] === '--' ? args.slice(1) : args;
      if (a.length < 2) return null;
      const t = { texts: a[0].alts, st: st.clone(), src, wrap: this.wrap, changed: new Set(), all: false };
      this.atTrap(t);
      st.traps.push(t);
      this.pending.push(t);
      return null;
    }
    const one = (l) => (l.some((f) => f.alts.length > 1) ? undefined : l.map((f) => f.alts[0])); // globs stay live: the shell expands them first
    if (base === 'echo') { const l = one(args.filter((f, i) => i > 0 || !/^-[neE]+$/.test(strs[0]))); return { out: l && [`${l.join(' ')}\n`] }; }
    if (base === 'printf') {
      const l = one(args.slice(1));
      if (l && /^(?:%s)(?:\\n|\\0| )?$/.test(strs[0] || '')) return { out: [l.join('\n')] };
      return { out: strs[0] && !/%/.test(strs[0]) && args[0].alts.length === 1 ? [args[0].alts[0].replace(/\\n/g, '\n')] : undefined };
    }
    if (base === 'cat' || base === 'tee') {
      const names = args.filter((f, i) => !strs[i].startsWith('-'));
      const input = stdin && stdin.text ? stdin.text : undefined;
      if (base === 'tee') { for (const f of names) this.files.set(scriptKey(f.alts[0]), input === undefined ? null : input); return { out: input }; }
      if (!names.length) return { out: input, roots: stdin && stdin.roots, wide: !!(stdin && stdin.wide) };
      if (strs.includes('-')) return null; // the input and other files together
      if (names.length === 1 && this.files.get(scriptKey(names[0].alts[0]))) return { out: this.files.get(scriptKey(names[0].alts[0])) };
    }
    return null;
  }

  // Run shell text. null text = the guard cannot see it; then only a visible `rm` nearby makes it a hit.
  script(texts, st, src) {
    if (!texts) { if (MENTIONS_RM.test(src)) this.hit('rm-wrapped', src, '看不到實際會執行的指令內容'); return null; }
    if ((this.scripts += 1) > 64) fail('巢狀太多');
    for (const t of texts) {
      const text = toText(t);
      if (!mayDelete(text) && !this.funcs.size && !/[;=]|\b(?:cd|unset|read|printf|mapfile|readarray|getopts|local|declare|typeset|set|shift|HOME)\b/.test(text)) continue;
      this.level = (this.level || 0) + 1;
      if (this.level > MAX_SCRIPT) fail('巢狀太深');
      let list;
      try { list = parse(text); } catch (e) {
        if (!(e instanceof Unreadable)) throw e;
        if (mayDelete(text)) this.hit('rm-wrapped', text, `看不懂這段語法（${e.message}）`);
        st.forget();
        list = [];
      }
      this.list(list, st);
      this.level -= 1;
    }
    return null;
  }

  shell(args, strs, st, stdin, src) {
    let i = 0;
    let body = -1;
    for (; i < strs.length; i += 1) {
      const a = strs[i];
      if (SHELL_VALUE_FLAGS.has(a)) { i += 1; continue; }
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) {
        body = i + 1 + (a.match(/[oO]/g) || []).length;
        while (/^[-+]/.test(strs[body] || '')) body += SHELL_VALUE_FLAGS.has(strs[body]) ? 2 : 1;
        break;
      }
      if (a === '-' || a === '--') { i += 1; break; }
      if (!/^[-+]/.test(a)) break;
    }
    if (body >= 0) {
      if (!args[body]) return null;
      return this.wrapped(() => this.script(args[body].alts, st.child(args.slice(body + 1).length ? args.slice(body + 1).map((f) => f.alts) : [[U]]), src));
    }
    if (args[i] && !strs.slice(0, i).includes('-s')) {
      const key = scriptKey(args[i].alts[0]);
      if (!this.files.has(key)) return null;
      return this.wrapped(() => this.script(this.files.get(key), st.child(args.slice(i).map((f) => f.alts)), src));
    }
    if (!stdin) return null;
    const text = stdin.file ? this.files.get(scriptKey(stdin.file[0])) : stdin.text;
    if (!text && !stdin.mentions) return null;
    return this.wrapped(() => this.script(text || null, st.child(), stdin.mentions && !text ? 'rm' : src));
  }

  xargs(base, args, strs, st, stdin, src) {
    let i = 0;
    let slot = base === 'parallel' ? '{}' : null;
    let file = false;
    let split = true; // items end at blanks, newlines or NUL
    let quotes = base === 'xargs';
    for (; i < strs.length; i += 1) {
      const a = strs[i];
      if (a === '--') { i += 1; break; }
      if (!/^-./.test(a)) break;
      if (/^(?:-a|--arg-file)/.test(a)) file = true;
      if (/^-[rtpx]*0|^--null$/.test(a)) quotes = false;
      if (/^(?:-d|--delimiter)/.test(a)) { quotes = false; split = /^(?:\\n|\\0|\n)$/.test(/^(?:-d|--delimiter)$/.test(a) ? strs[i + 1] || '' : a.replace(/^(?:-d|--delimiter=)/, '')); }
      if (base === 'parallel' && /^--(?:wd|workdir)/.test(a)) { st = st.clone(); st.cwd = [U]; if (!a.includes('=')) i += 1; continue; }
      if (/^-[0rtpx]*I$/.test(a)) { slot = strs[i + 1] || null; i += 1; continue; }
      const m = /^(?:-[0rtpx]*I|-i|--replace=)(.+)$/.exec(a);
      if (m) { slot = m[1]; continue; }
      if (a === '-i' || a === '--replace') { slot = '{}'; continue; }
      if (XARGS_VALUE_FLAGS.has(a) || /^-[0rtpx]+[LnPsadE]$/.test(a)) i += 1;
    }
    let cmd = args.slice(i);
    let items = [L];
    let roots = null;
    const sep = base === 'parallel' ? strs.indexOf(':::', i) : -1;
    if (sep >= 0) { items = args.slice(sep + 1).flatMap((f) => f.alts); cmd = args.slice(i, sep); }
    else if (!file && stdin && stdin.roots) { items = stdin.roots; roots = items; }
    else if (!file && split && stdin && stdin.text) {
      items = stdin.text.flatMap((t) => t.split(slot ? /[\n\0]+/ : /[\s\0]+/)).filter(Boolean)
        // an escape echo may or may not have turned into another character; xargs itself drops quotes
        .map((v) => (/\\[abcefnrtvxuU0-9]/.test(v) ? L : quotes ? v.replace(/['"\\]/g, '') : v));
    }
    if (!cmd.length || !items.length) return null;
    const used = slot && cmd.some((f) => f.alts.some((v) => toText(v).includes(slot)));
    const filled = used
      ? cmd.map((f) => ({ raw: f.raw, alts: f.alts.flatMap((v) => (toText(v).includes(slot) ? items.map((x) => toText(v).split(slot).join(x)) : [v])) }))
      : [...cmd, { raw: roots ? 'find 找到的路徑' : 'xargs 讀進來的路徑', alts: items }];
    return this.wrapped(() => this.nested(filled, st, src, !!roots || !!(stdin && stdin.wide)));
  }

  // A command run by xargs or find: rm there deletes whatever the list holds, so it counts as recursive with a find list.
  nested(words, st, src, wide) {
    const u = this.unwrap(words, st.clone());
    if (u && u.base === 'rm') return this.rm(u.args, st, src, wide);
    return this.run(words, st.clone(), null, src);
  }

  find(args, strs, st, src) {
    let i = 0;
    let follow = false;
    while (/^-(?:[HLP]|O\d*|D)$/.test(strs[i] || '')) { follow = follow || /^-[HL]$/.test(strs[i]); i += strs[i] === '-D' ? 2 : 1; }
    const from = i;
    while (i < strs.length && !/^[-(!]/.test(strs[i])) i += 1;
    const roots = i > from ? args.slice(from, i).flatMap((f) => f.alts) : ['.'];
    const raw = i > from ? args.slice(from, i).map((f) => f.raw).join(' ') : '.';
    const acts = []; // what it does with each path, in order
    const depth = { min: 0, max: Infinity };
    for (; i < strs.length; i += 1) {
      const a = strs[i];
      const exec = /^-(?:exec|ok)(dir)?$/.exec(a);
      if (a === '-follow' || a === '-files0-from') follow = true;
      else if (a === '-mindepth' || a === '-maxdepth') { i += 1; if (/^\d+$/.test(strs[i] || '')) depth[a.slice(1, 4)] = Number(strs[i]); }
      else if (a === '-delete') acts.push({ del: true });
      else if (a === '-print' || a === '-print0') acts.push({ print: true });
      else if (a === '-ls') acts.push({ out: [L] });
      else if (a === '-printf') { i += 1; acts.push({ format: args[i] ? args[i].alts : [''] }); }
      else if (/^-f(?:print0?|ls|printf)$/.test(a)) { // to a file, unless that file is the output itself
        i += 1;
        const seen = !/^[\w.\/-]+$/.test(strs[i] || '') || /^\/(?:dev|proc)\//.test(strs[i]) && strs[i] !== '/dev/null';
        if (a === '-fprintf') i += 1;
        acts.push(!seen ? {} : a === '-fprintf' ? { format: args[i] ? args[i].alts : [''] } : a === '-fls' ? { out: [L] } : { print: true });
      } else if (FIND_VALUE_PREDS.test(a)) i += 1;
      else if (exec) {
        const words = [];
        for (i += 1; i < strs.length && strs[i] !== ';' && !(strs[i] === '+' && strs[i - 1] === '{}'); i += 1) words.push(args[i]);
        acts.push({ words, dir: !!exec[1] });
      }
    }
    const found = follow ? [L] : roots;
    this.wrapped(() => {
      for (const act of acts) {
        if (act.del) this.targets([{ raw, alts: found }], st, src);
        else if (act.words) act.out = this.findExec(act, found, raw, depth, st, src);
      }
    });
    if (acts.every((x) => x.print)) return { roots: found };
    // Each record has to end by itself; otherwise the next one is joined to it and the paths are not the ones written.
    const out = acts.flatMap((x) => (x.print ? found.map((r) => `${r}\n`) : x.format ? x.format.flatMap((v) => findFormat(toText(v), found, depth)) : x.out || []));
    const alone = out.length === 1 && depth.max === 0;
    return { out: out.length ? out.map((t) => (alone || /[\s\0]$/.test(t) ? t : L)) : [''], wide: true };
  }

  // One -exec / -execdir command; returns what it may print.
  findExec({ words, dir }, found, raw, depth, st, src) {
    const sub = st.clone();
    let paths = found;
    if (dir) { // runs in the directory that holds the found item
      paths = found.flatMap((r) => (/^[/\uE010-\uE015]/.test(r) ? [r] : st.cwd ? st.cwd.map((d) => `${d}/${r}`) : [U]));
      const dirs = [...new Set(paths.flatMap((r) => this.holders(r, depth)))];
      sub.cwd = dirs.some(unknown) ? [U] : dirs;
    }
    const put = (v, r) => (dir ? v.replace(/\/\{\}/g, `/${U}`) : v).split('{}').join(r);
    const r = this.nested(words.map((f) => ({
      raw: f.raw.includes('{}') ? raw : f.raw,
      alts: f.alts.flatMap((v) => (toText(v).includes('{}') ? paths.map((x) => put(toText(v), x)) : [v])),
    })), sub, src, true);
    const u = this.unwrap(words, st.clone());
    if (!u) return [L];
    const said = u.strs.filter((a) => /^-/.test(a));
    if (SILENT.test(u.base) && !said.some((a) => /^-(?:[a-zA-Z]*[vc]|-(?:verbose|changes))/.test(a))) return [];
    if (/^[ef]?grep$/.test(u.base) && said.some((a) => /^-[a-zA-Z]*q|^--quiet$|^--silent$/.test(a))) return [];
    if (/^[ef]?grep$/.test(u.base) && said.some((a) => /^-[a-zA-Z]*[lL]|^--files-with/.test(a)) && u.strs[u.strs.length - 1] === '{}' && !dir) return found.map((x) => `${x}\n`);
    return r && r.out ? r.out : [L];
  }

  // The directories an item found under r can sit in: the one above r (r itself), r, and those further down.
  holders(r, depth) {
    if (unknown(r) || (/^[\uE011\uE013]$/.test(r) && depth.min < 1)) return [U];
    const at = r.replace(/(?!^)\/+$/, '');
    const above = at === '/' || /(?:^|\/)\.$/.test(at) ? at : at.slice(0, at.lastIndexOf('/')) || '/';
    const out = depth.min < 1 ? [above] : [];
    if (depth.max < 1) return out;
    out.push(at, `${at}/x`);
    const lex = steps(at);
    if (lex) for (const h of ['/', ...this.homes]) { // home or its parents are among those further down
      const hc = h.split('/').filter(Boolean);
      if (lex.comps.length > hc.length || !lex.comps.every((c, k) => matches(c, hc[k]))) continue;
      for (let k = lex.comps.length; k <= hc.length; k += 1) out.push(`/${hc.slice(0, k).join('/')}`);
      out.push(`${h}/x`);
    }
    return out;
  }

  // ---- the verdict on one rm ----
  rm(args, st, src, wide) {
    let recursive = wide;
    let maybe = false; // an unread word might hold -r
    let options = true;
    let given = false; // an option was written out before this word
    const hidden = new Map(); // words that may be options holding -r -> true when written or named as one
    const targets = [];
    for (const f of args) {
      const flags = options && f.alts.every((v) => /^-./.test(v));
      if (options && f.alts.length === 1 && f.alts[0] === '--') { options = false; continue; }
      if (options && f.alts.some((v) => /^-[a-zA-Z]*[rR]|^--r/.test(v))) recursive = true;
      if (flags) {
        given = true;
        if (f.alts.some((v) => /[\uE010-\uE015]/.test(v))) hidden.set(f, true);
        continue;
      }
      // An unread word is an option when it comes first, or is named or written like one; after a written option it is a file.
      if (options && f.alts.some((v) => /^[\uE010\uE013][^/]*$/.test(v)) && ((!given && !targets.length) || OPTION_WORD.test(f.raw)) && !emptyVar(f.raw, st)) hidden.set(f, OPTION_WORD.test(f.raw));
      if (options && f.alts.some((v) => /^[\uE010\uE013]/.test(v))) maybe = true;
      targets.push(f);
    }
    if (recursive) this.targets(targets, st, src);
    else this.plain(targets, st, src);
    if (recursive) return null;
    if (hidden.size) {
      const at = this.hits.length;
      // `rm "$F" "$G"` reads as two files: when only its place makes the first an option, a lone variable after it passes.
      const sure = [...hidden.values()].some(Boolean);
      this.targets(targets.filter((f) => !hidden.has(f) && (sure || !f.alts.every((v) => v === U))), st, src);
      for (const h of this.hits.slice(at)) { h.recursive = false; h.why += '；選項看不出來，可能帶 -r'; }
    } else if (maybe) this.targets(targets.filter((f) => !f.alts.some((v) => /[\uE010-\uE015]/.test(v))), st, src);
    return null;
  }

  // rm without -r: one named file passes even when the name is unread. A glob or a list on an unread path, and anything
  // that is home or root, does not.
  plain(fields, st, src) {
    for (const f of fields) {
      const alts = f.alts.filter((v) => /[\uE000-\uE002\uE014]/.test(v) || (this.judge(v, st.cwd, false) || {}).home);
      this.targets([{ raw: f.raw, alts }], st, src, false);
    }
  }

  targets(fields, st, src, recursive = true) {
    for (const f of fields) {
      for (const v of f.alts) {
        // A failed mktemp leaves `rm -rf ""`, which deletes nothing, when the variable is the whole target; with more path after it, it is not.
        const j = v === '' ? recursive && { home: true, why: '路徑是空的' } : v === M && !/\$\(|`/.test(f.raw) ? null : this.judge(v, st.cwd, recursive);
        if (!j) continue;
        this.hit(j.home ? 'rm-home-root' : this.wrap ? 'rm-wrapped' : 'rm-var-target', f.raw, j.why, src, recursive);
        break;
      }
    }
  }

  hit(rule, target, why, src, recursive = true) {
    this.hits.push({ rule, target, why, src, recursive });
  }

  // null = safe; else { home, why }.
  judge(value, cwd, recursive = true) {
    if (value.includes(M)) return { why: 'mktemp 失敗時這個變數是空的，後面的刪除仍會執行' };
    if (/[\uE010\uE014]/.test(value)) return { why: '用到的變數、$(…) 或讀進來的內容，在這條命令裡看不出一定有值' };
    if (value.includes(T)) return { home: /^\uE015\/*$/.test(value), why: '~帳號、~+、~-，或這條命令改過 HOME／把這個變數設成家目錄，實際路徑看不出來' };
    const link = procLink(value);
    if (link) { // this shell's directory, not the hook's
      if (!link.root && (!cwd || cwd.some(procLink))) return { why: '/proc 裡的 cwd 指到現在的目錄，而這裡看不出現在在哪個目錄' };
      for (const d of link.root ? [''] : cwd) { const j = this.judge(`${d}/${link.rest}`, cwd, recursive); if (j) return j; }
      return null;
    }
    if (/^[/\uE011\uE013]/.test(value)) return this.place(value, recursive);
    const rel = steps(value);
    // Unknown directory: a named child is fine, the directory itself or everything in it is not.
    if (!cwd) return rel === null || rel.up || rel.comps.every(isAll) || (recursive && tooBroad(rel.comps)) ? { why: '前面的 cd 不一定成功，看不出現在在哪個目錄' } : null;
    if (cwd.some(unknown)) return { why: '相對路徑會在哪個目錄執行看不出來' };
    for (const d of cwd) { const j = this.place(`${d}/${value}`, recursive); if (j) return j; }
    return null;
  }

  place(p, recursive) {
    const lex = steps(p);
    if (lex === null) return { why: '.. 會退到看不出來的路徑之外' };
    const bad = (comps) => {
      const wide = recursive && broad(comps);
      if (wide && (wide.dir.length === 0 || (wide.fixed <= 1 && this.homes.some((h) => { const hc = h.split('/').filter(Boolean); return hc.length === wide.dir.length && hc.every((c, k) => matches(wide.dir[k], c)); })))) return true;
      if (comps.some((c) => /[\uE011\uE013]/.test(c))) return false;
      return ['/', ...this.homes].some((h) => {
        const hc = h.split('/').filter(Boolean);
        const n = Math.min(hc.length, comps.length);
        for (let i = 0; i < n; i += 1) if (!matches(comps[i], hc[i])) return false;
        return comps.slice(hc.length).every(isAll);
      });
    };
    const why = { home: true, why: '這是家目錄、根目錄、家目錄的上層，或是它們底下的全部內容（含範圍太大的萬用字元）' };
    if (bad(lex.comps)) return why;
    if (/[\uE011\uE013]/.test(p)) return null;
    const real = physical(p);
    return real !== null && bad(steps(real).comps) ? why : null;
  }
}

// Commands that print nothing unless asked to.
const SILENT = /^(?:rm|rmdir|unlink|mv|cp|ln|mkdir|touch|chmod|chown|chgrp|test|\[|true|false)$/;
// What find -printf prints for the paths found under each root. A directive or escape not listed here is unknown.
function findFormat(format, roots, depth) {
  const parts = format.match(/%[-+ #0-9.]*(?:[ABCT][\s\S]|[\s\S])?|\\[0-7]{1,3}|\\[\s\S]?|[^%\\]+/g) || [];
  const esc = { n: '\n', t: '\t', r: '\r', f: '\f', v: '\v', '\\': '\\' };
  const out = new Set();
  for (const r of roots) {
    const cut = r.replace(/(?!^)\/+$/, '');
    const slash = cut.lastIndexOf('/');
    const own = { p: r, h: slash > 0 ? cut.slice(0, slash) : slash === 0 ? '/' : '.', f: cut.slice(slash + 1) || '/', P: '' };
    const below = { p: r, h: r, f: G, P: G };
    for (const at of [...(depth.min < 1 ? [own] : []), ...(depth.max > 0 ? [below] : [])]) {
      out.add(unknown(r) ? L : parts.map((x) => {
        if (x === '%%') return '%';
        if (x === '%H') return r;
        if (x[0] === '%') return x.length === 2 && x[1] in at ? at[x[1]] : L;
        if (x[0] !== '\\') return x;
        return /^\\[0-7]/.test(x) ? String.fromCharCode(parseInt(x.slice(1), 8)) : esc[x[1]] || L;
      }).join(''));
    }
  }
  return [...out];
}

// $FLAGS, "${RM_OPTS}", ${R:+-r}
const OPTION_WORD = /^"?\$\{?\w*(?:flag|opt|arg|param)s?\w*\}?"?$|^"?\$\{\w+:?[-+=]["']?-/i;
// A variable this command set to nothing: neither an option nor a path.
const emptyVar = (raw, st) => { const m = /^"?\$(?:(\w+)|\{(\w+)\})"?$/.exec(raw); const v = m && st.vars.get(m[1] || m[2]); return !!v && v.every((x) => x === ''); };
const BRACKET = /\uE002[!^]?\]?(?:\uE002:\w+:\]|[^\]])*\]/g; // [a-z], []x], [[:alpha:]]
const isAll = (c) => c.length > 1024 || /[\uE000-\uE002]/.test(c) && /^\.?$/.test(c.replace(BRACKET, '').replace(/[\uE000-\uE002.]/g, ''));
// A path that ends in a glob (after dropping any `/*` behind it): the directory it is in and how many characters are fixed.
function broad(comps) {
  let n = comps.length;
  while (n > 0 && isAll(comps[n - 1])) n -= 1;
  const last = comps[n - 1];
  if (!last || !/[\uE000-\uE002]/.test(last)) return null;
  return { dir: comps.slice(0, n - 1), fixed: last.replace(BRACKET, '').replace(/[\uE000-\uE002\uE011\uE013]/g, '').length };
}
const tooBroad = (comps) => { const b = broad(comps); return !!b && b.dir.length === 0 && b.fixed <= 1; };
function matches(pattern, name) {
  if (!/[\uE000-\uE002]/.test(pattern)) return pattern === name;
  if (pattern.length > 1024) return true;
  const re = pattern.replace(BRACKET, QM).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\uE000/g, '.*').replace(/[\uE001\uE002]/g, '.');
  return new RegExp(`^${re.replace(/(?:\.\*)+/g, '.*')}$`, 's').test(name);
}
// /proc/self/cwd, /proc/<pid>/cwd, /proc/<pid>/root and what follows: { root, rest }; null for any other path. The path is
// followed up to the link before a `..` after it is folded.
function procLink(p) {
  if (p[0] !== '/') return null;
  const parts = p.split('/').filter((c) => c !== '' && c !== '.');
  const comps = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] === '..') { comps.pop(); continue; }
    comps.push(parts[i]);
    if (!matches(comps[0], 'proc') || !(comps.length === 3 || (comps.length === 5 && matches(comps[2], 'task')))) continue;
    if (!/^(?:self|thread-self|\d+)$|[\uE000-\uE002\uE011\uE013]/.test(comps[1])) continue;
    const last = comps[comps.length - 1];
    if (matches(last, 'cwd')) return { root: false, rest: parts.slice(i + 1).join('/') };
    if (matches(last, 'root')) return { root: true, rest: parts.slice(i + 1).join('/') };
  }
  return null;
}
// Path components with `.` and `..` folded; null when `..` climbs over an unknown part.
function steps(p) {
  const comps = [];
  let up = false;
  for (const c of p.split('/')) {
    if (c === '' || c === '.') continue;
    if (c !== '..') { comps.push(c); continue; }
    if (!comps.length) { up = true; continue; }
    if (/[\uE011\uE013]/.test(comps.pop())) return null;
  }
  return { comps, up };
}
// Where the path really leads through symlinks, up to the first glob. rm removes a final link itself unless `/` follows it.
function physical(p) {
  const glob = p.search(/[\uE000-\uE002]/);
  const at = glob < 0 ? -1 : p.lastIndexOf('/', glob) + 1;
  let head = at < 0 ? p : p.slice(0, at);
  let tail = at < 0 ? '' : p.slice(at);
  if (at < 0 && !/\/\.{0,2}$/.test(p)) { const cut = p.lastIndexOf('/') + 1; head = p.slice(0, cut); tail = p.slice(cut); }
  try { return `${fs.realpathSync.native(head || '/')}/${tail}`; } catch { return null; }
}
const scriptKey = (v) => toText(v).replace(/^(?:\.\/)+/, '');

// {1..3}, {a..e}, {1..9..2}: every name; null when there are too many or an end is not known. Anything else stays text.
function braceRange(body) {
  if (/[\uE010-\uE015]/.test(body)) return null;
  const m = /^(?:(-?\d+)\.\.(-?\d+)|([A-Za-z])\.\.([A-Za-z]))(?:\.\.(-?\d+))?$/.exec(body);
  if (!m) return [`{${body}}`];
  const [from, to] = m[3] ? [m[3].charCodeAt(0), m[4].charCodeAt(0)] : [Number(m[1]), Number(m[2])];
  const step = Math.abs(Number(m[5])) || 1;
  if (!(Math.abs(to - from) / step < MAX_ALTS)) return null;
  const width = !m[3] && [m[1], m[2]].some((x) => /^-?0\d/.test(x)) ? Math.max(m[1].length, m[2].length) : 0;
  const out = [];
  for (let k = 0; k <= Math.abs(to - from); k += step) {
    const n = from < to ? from + k : from - k;
    out.push(m[3] ? String.fromCharCode(n) : (n < 0 ? '-' : '') + String(Math.abs(n)).padStart(width - (n < 0 ? 1 : 0), '0'));
  }
  return out;
}

// Live {a,b}: every combination, as the shell does it. A brace without a comma stays text.
function expandBraces(v) {
  const groups = v.split(OB).length - 1;
  if (groups > 4 || (groups > 1 && v.split(CM).length > 25)) return [U];
  if (!groups) return [v.replace(/[\uE004\uE005]/g, (c) => PLAIN[c])];
  const run = /\uE003([^\uE003\uE004\uE005]*\.\.[^\uE003\uE004\uE005]*)\uE004/.exec(v);
  if (run) {
    const names = braceRange(run[1]);
    if (!names) return [U];
    const text = names.length > 1 ? OB + names.join(CM) + CB : names[0];
    return expandBraces(v.slice(0, run.index) + text + v.slice(run.index + run[0].length));
  }
  const m = /\uE003([^\uE003\uE004]*)\uE004/.exec(v); // innermost first
  if (!m) return [v.replace(/[\uE003-\uE005]/g, (c) => PLAIN[c])];
  const pre = v.slice(0, m.index);
  const post = v.slice(m.index + m[0].length);
  if (!m[1].includes(CM)) return expandBraces(`${pre}{${m[1]}}${post}`);
  const out = m[1].split(CM); // an inner group's alternatives join the outer comma list
  const opens = (pre.match(/\uE003/g) || []).length - (pre.match(/\uE004/g) || []).length;
  if (opens > 0) {
    const start = Math.max(pre.lastIndexOf(OB), pre.lastIndexOf(CM)) + 1;
    const rest = /^[^\uE003\uE004\uE005]*/.exec(post)[0];
    return expandBraces(pre.slice(0, start) + out.map((x) => pre.slice(start) + x + rest).join(CM) + post.slice(rest.length));
  }
  const all = out.flatMap((x) => expandBraces(pre + x + post));
  return all.length > MAX_ALTS ? [U] : all;
}

// Cheap first look, and the fallback for text the parser cannot read: could this delete recursively?
function mayDelete(text) {
  const t = text.replace(/['"\\]/g, '');
  return MENTIONS_RM.test(t) || (t.includes('find') && t.includes('-delete'));
}
const looksRecursive = (text) => /\s-[a-zA-Z]*[rR]|\s--r|xargs|\bfind\b/.test(text.replace(/['"\\]/g, ''));

// A command that runs as it stands and deletes nothing unnamed, and in words what to change.
function advice(h) {
  const t = h.target;
  if (h.rule !== 'rm-home-root' && /\$/.test(t) && !/HOME/.test(h.why) && !/\$\(|[`<>\s\uE000-\uE02F]|(?<!\$)\{|\$\{\w+[^\w}]|\$[^\w{]/.test(t)) {
    const rm = h.recursive === false ? 'rm -f' : 'rm -rf';
    return { how: '變數改用 :? 寫法，空的時候會停下來不刪。', rewrite: `${rm} ${t.replace(/\$(?:(\w+)|\{(\w+)\})/g, (_, a, b) => `\${${a || b}:?}`)}` };
  }
  // Only a plain word is safe to show again: no substitution, separator or redirect.
  const plain = !/^["']*$/.test(t) && /^(?:"[^"`\\]*"|[^\s"'`\\;&|<>()#])+$/.test(t) && !/\$\(|[<>…\n\uE000-\uE02F]/.test(t);
  return { how: '先用下面的指令看目標是什麼，再把要刪的子目錄寫成完整路徑去刪。', rewrite: plain ? `ls -d -- ${t}` : 'ls -la' };
}

/**
 * Every dangerous recursive delete in a Bash command: [{ rule, target, why, rewrite }], empty when there is none.
 * opts: cwd (the call's directory), homedir (default $HOME). Reads symlinks on the paths named; runs nothing.
 */
function detectRecursiveRm(cmd, opts = {}) {
  const raw = (typeof cmd === 'string' ? cmd : '').replace(/[\uE000-\uE02F]/g, U);
  if (!mayDelete(raw)) return [];
  const homedir = path.resolve(opts.homedir || process.env.HOME || os.homedir());
  const homes = new Set([homedir]);
  try { homes.add(os.userInfo().homedir); } catch { /* no passwd entry */ }
  for (const h of [...homes]) { try { homes.add(fs.realpathSync(h)); } catch { /* not there */ } }
  homes.delete('/');
  let w;
  for (const homeTouched of [false, true]) {
    w = new Walker(raw, { homedir, homes: [...homes], homeTouched });
    try {
      w.walk(parse(raw), new State([path.resolve(opts.cwd || process.cwd())]));
    } catch (e) {
      // Anything that stops the walk counts as unread text, never as a pass.
      if (looksRecursive(raw)) w.hits.push({ rule: 'rm-var-target', target: raw.trim().slice(0, 80), unread: true, why: `看不懂這條命令的語法（${e instanceof RangeError ? '巢狀太深' : e.message}），無法確認要刪什麼` });
    }
    if (!w.touched) break;
  }
  const seen = new Set();
  return w.hits.filter((h) => { const k = `${h.rule}\0${h.target}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((h) => {
      const { how, rewrite } = h.unread ? advice({ ...h, target: '\n' }) : advice(h);
      return { rule: h.rule, target: h.target, why: `${h.recursive === false ? '刪除' : '遞迴刪除'} ${h.target}：${h.why}。${how}`, rewrite };
    });
}

module.exports = { detectRecursiveRm };
