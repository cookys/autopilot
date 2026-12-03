#!/usr/bin/env node
/**
 * pm-terminal-call-guard — PreToolUse/Bash + mcp__fleet__task_(cancel|accept|reject)
 * (default-on, inert until config `pm_terminal_guard` is true or AUTOPILOT_PM_TERMINAL_GUARD=1)
 *
 * PM tracking-loss plan v3, M1 "P0 入口" (Fleet-Task 01M8NBBPZ1E5H01C4AD0X41TD6). The failure it blocks: a seat
 * cancels, accepts or rejects tasks in a loop, through `$t`, a command substitution, a pipe/xargs, a `bash -c`
 * string or a short id, so a terminal state lands on the wrong task and its open items are lost (E01-E05).
 *
 * Bash: the command is lexed statically (never executed, never expanded, no file read). A terminal call is a simple
 * command `fleet task cancel|accept|reject <id> ...`. The whole command is refused (zero writes) when a terminal call
 * sits in a loop / `$(...)` / backticks / a `bash -c` or `eval` string / either side of a pipe or under xargs, when
 * its id is not a literal 26-char id, or when the command holds more than one terminal call. One literal call, queries
 * and text that merely quotes the words all pass. A cancel has exactly one destination. That line must start
 * its own line (leading spaces or tabs allowed): `殘餘: successor:<26-char id>`, `殘餘: done_elsewhere:<evidence>`
 * or `殘餘: obsolete:<authorization>` (the P0 carrier of the per-item disposition). A mention inside a sentence
 * does not satisfy it. The successor id ends at the end of the note, whitespace, or ; , ； ， 。 — a longer token
 * is refused. Every `successor:` / `done_elsewhere:` / `obsolete:` anywhere in the note counts, so a second kind
 * on the same line is two destinations and is refused. The successor id must differ from the task being cancelled.
 * MCP `successor` /
 * `drop_reason` and Bash `--successor` / `--drop-reason` (including `--successor=<id>`) are that same destination:
 * a set successor must be a literal 26-char id, match the note's `殘餘: successor:` line, and cannot be combined
 * with drop_reason. The block also names `node scripts/pm-task-readback.js <ids...>`.
 * MCP: the same id and 殘餘 rules on task_id / note.
 *
 * SUNSET: P1 — the fleet authoritative writer validates ids and dispositions at the commit point; remove this copy then.
 * Opt-out: AUTOPILOT_PM_TERMINAL_GUARD=0. Fail-open: any internal error -> one stderr line, exit 0.
 */
'use strict';
require('./_shared/hook-log.js').armStats('pm-terminal-call-guard', module);

const fs = require('fs');
const { configPath } = require('../scripts/lib/config-path.js');
const readback = require('../scripts/lib/pm-readback.js');

const VERBS = new Set(['cancel', 'accept', 'reject']);
const ID26 = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const WRAPPERS = new Set(['timeout', 'nice', 'ionice', 'sudo', 'doas', 'env', 'command', 'exec', 'time', 'nohup', 'stdbuf', 'setsid']);
const WRAPPER_VALUE = new Set(['-u', '-g', '-h', '-p', '-C', '-U', '-D', '-R']);
const VALUE_FLAGS = new Set(['--note', '--reason', '--at', '--due', '--until', '-m', '--by', '--ask', '--successor', '--drop-reason']);
const LOOP_OPEN = new Set(['for', 'while', 'until']);
const CONTROL = new Set(['do', 'then', 'else', 'elif', '!']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const CALL_TEXT = /fleet\s+(?:--?\S+\s+)*task\s+(cancel|accept|reject)\b/;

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

// A terminal call: { verb, id, idDyn, note } or null.
function terminalCall(words) {
  const w = normalize(words);
  if (!w.length) return null;
  const base = w[0].text.split('/').pop();
  if (base !== 'fleet' && !w[0].dyn) return null;
  let k = 1;
  while (k < w.length && w[k].text.startsWith('-')) k += 1;
  let verb;
  let dynSub = false;
  if (w[k] && w[k].text === 'task' && w[k + 1] && (VERBS.has(w[k + 1].text) || w[k + 1].dyn)) { verb = VERBS.has(w[k + 1].text) ? w[k + 1].text : '?'; }
  else if (base === 'fleet' && w[k] && w[k].dyn && w[k + 1] && VERBS.has(w[k + 1].text)) { verb = w[k + 1].text; dynSub = true; }
  else return null;
  let id = null;
  let note = null;
  let successor;
  let dropReason;
  for (let m = k + 2; m < w.length; m += 1) {
    const t = w[m].text;
    if (t === '--note' && w[m + 1]) { note = w[m + 1].text; m += 1; continue; }
    if (t.startsWith('--note=')) { note = t.slice(7); continue; }
    if (t === '--successor' || t.startsWith('--successor=')) {
      successor = t.startsWith('--successor=') ? t.slice('--successor='.length) : (w[m + 1] ? w[m + 1].text : '');
      if (t === '--successor') m += 1;
      continue;
    }
    if (t === '--drop-reason' || t.startsWith('--drop-reason=')) {
      dropReason = t.startsWith('--drop-reason=') ? t.slice('--drop-reason='.length) : (w[m + 1] ? w[m + 1].text : '');
      if (t === '--drop-reason') m += 1;
      continue;
    }
    if (VALUE_FLAGS.has(t)) { m += 1; continue; }
    if (/^[0-9&]*[<>]/.test(t)) { if (/^[0-9&]*(>>?|<)$/.test(t)) m += 1; continue; }
    if (t.startsWith('-')) continue;
    if (id === null) id = w[m];
  }
  return { verb, id: id ? id.text : '', idDyn: id ? id.dyn : false, note, successor, dropReason, dynVerb: verb === '?' || dynSub };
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

function scan(command, ctx, found) {
  const { segs, subs } = lex(stripHeredocs(command));
  let loop = 0;
  for (const s of segs) {
    const first = s.words[0].text;
    if (LOOP_OPEN.has(first)) loop += 1;
    const w = normalize(s.words);
    const head = w[0] ? w[0].text : '';
    const text = s.words.map((x) => x.text).join(' ');
    const call = terminalCall(s.words);
    const piped = s.before === '|' || s.after === '|';
    if (call) {
      found.push({ ...call, why: loop > 0 ? 'loop' : (ctx.sub ? 'sub' : (piped ? 'pipe' : (call.dynVerb ? 'dynverb' : null))) });
    } else if ((head === 'xargs' || head === 'parallel') && CALL_TEXT.test(text)) {
      found.push({ verb: '?', id: '', idDyn: true, note: null, why: 'xargs' });
    } else if ((SHELLS.has(head) && w.some((x) => x.text === '-c' || /^-[a-z]*c$/.test(x.text))) || head === 'eval') {
      const body = w.slice(1).map((x) => x.text).join(' ');
      if (CALL_TEXT.test(body)) found.push({ verb: '?', id: '', idDyn: true, note: null, why: 'string' });
    }
    if (first === 'done') loop = Math.max(0, loop - 1);
  }
  for (const inner of subs) scan(inner, { sub: true }, found);
}

// Text piped or here-stringed into a shell: the call is invisible to the lexer.
const SHELL_READER = /\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash)\b|\b(?:bash|sh|zsh|dash)\b[^\n|;&]*<<</;

const WHY = {
  loop: '終態呼叫在 for/while/until 迴圈裡',
  sub: '終態呼叫在命令替換（$(...) 或反引號）裡',
  pipe: '終態呼叫在管線的一側',
  xargs: '終態呼叫經 xargs 組出',
  string: '終態呼叫藏在 bash -c / eval 字串或餵給 shell 的文字裡',
  dynverb: '終態動詞是變數，無法靜態確認',
};

let ctxRaw = '';

// A required destination starts its own line. A successor id is exactly 26 chars and then ends
// (end, whitespace, or ; , ； ， 。). A longer token is not a destination.
const DEST_LINE = /(?:^|\n)[ \t]*殘餘:[ \t]*(successor:([0-9A-HJKMNP-TV-Z]{26})(?=$|[\s;,；，。])|done_elsewhere:\S+|obsolete:\S+)/g;
const SUCC_TOKEN = /(?:^|\n)[ \t]*殘餘:[ \t]*successor:([^\s;,；，。]*)/g;
const DEST_MENTION = /successor:|done_elsewhere:|obsolete:/g;

function destinations(text) {
  const out = [];
  const re = new RegExp(DEST_LINE.source, 'g');
  let m;
  while ((m = re.exec(text || ''))) {
    if (m[2]) out.push({ kind: 'successor', id: m[2] });
    else if (m[1].startsWith('done_elsewhere:')) out.push({ kind: 'done_elsewhere' });
    else out.push({ kind: 'obsolete' });
  }
  return out;
}

function successorTokens(text) {
  const out = [];
  const re = new RegExp(SUCC_TOKEN.source, 'g');
  let m;
  while ((m = re.exec(text || ''))) out.push(m[1]);
  return out;
}

function mentionCount(text) {
  return ((text || '').match(DEST_MENTION) || []).length;
}

// A heredoc note is stripped before lexing; the body still sits in the raw command.
function cancelNote(note) {
  const n = note || '';
  if (destinations(n).length || !/<</.test(n)) return n;
  return ctxRaw || n;
}

const MISSING_DEST = 'cancel 的 note 缺「殘餘: successor:<26 碼單號>」「殘餘: done_elsewhere:<完成證據>」或「殘餘: obsolete:<授權紀錄>」其中一行';

function checkDisposition(c, problems) {
  const text = cancelNote(c.note);
  const dests = destinations(text);
  const hasSucc = c.successor !== undefined && c.successor !== null && String(c.successor) !== '';
  const hasDrop = c.dropReason !== undefined && c.dropReason !== null && String(c.dropReason) !== '';
  if (mentionCount(text) > 1) problems.push('cancel 的 note 有多於一個處置去向（successor、done_elsewhere、obsolete 只能留一行）');
  if (!hasSucc) {
    if (!dests.length) problems.push(MISSING_DEST);
    if (dests.some((d) => d.kind === 'successor' && d.id === c.id)) problems.push('successor 不能等於被取消的單號');
    return;
  }
  const succ = String(c.successor);
  if (hasSucc && !ID26.test(succ)) problems.push(`successor 必須逐字寫出完整 26 碼，現為「${succ}」`);
  if (dests.some((d) => d.kind === 'successor' && d.id === c.id)) problems.push('successor 不能等於被取消的單號');
  if (hasSucc && hasDrop) problems.push('successor 與 drop_reason 不能同時指定');
  if (dests.some((d) => d.kind !== 'successor')) problems.push('已指定 successor，note 再寫別種處置就是兩個去向');
  const tokens = successorTokens(text);
  if (tokens.length !== 1 || tokens[0] !== succ) problems.push('note 的「殘餘: successor:」必須等於指定的 successor');
}

function checkCall(c, problems) {
  if (c.why) problems.push(WHY[c.why]);
  if (c.verb !== '?' && (c.idDyn || !ID26.test(c.id))) problems.push(`單號必須逐字寫出完整 26 碼，現為「${c.id || '（空）'}」`);
  if (c.verb === 'cancel') checkDisposition(c, problems);
}

function isReadbackScript(text) {
  return /(^|\/)pm-task-readback\.js$/.test(text);
}

// require/import of anything but a few plain builtins (incl. crypto), a child process, or the script's own name.
const EVAL_LOADS = /pm-task-readback|child_process|\b(?:require|import)\b(?!\s*\(\s*['"](?:node:)?(?:fs|path|os|util|crypto)['"]\s*\))/;

function isReadbackInvocation(words) {
  const w = normalize(words);
  if (!w.length) return false;
  const head = w[0].text.split('/').pop();
  const idx = w.findIndex((x) => isReadbackScript(x.text));
  if (idx < 0) return false;
  if (idx === 0) return true;
  if (head !== 'node') return false;
  const before = w.slice(1, idx);
  if (!before.some((x) => /^(?:-pe?|-e|--eval|--print)(?:=|$)/.test(x.text))) return true;
  // node -e/-p code before the script name: the name is only an argument, unless that code can load or spawn it.
  return EVAL_LOADS.test(before.map((x) => x.text).join(' '));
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

const READBACK_LOST = 'pm-task-readback.js 的標準輸出被導走（>、>>、&>、管線或 $(...)／反引號擷取），內容沒有進到這個 session。請直接跑 node scripts/pm-task-readback.js <ids...>；單獨的 2>&1 可以。';

// The script text really runs the read-back (not merely names the file), at any shell -c depth.
function runsReadback(command) {
  const { segs, subs } = lex(commandText(command));
  return segs.some((s) => {
    const body = shellScriptBody(s.words);
    return isReadbackInvocation(s.words) || (body !== null && runsReadback(body));
  }) || subs.some(runsReadback);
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

// Redirects and pipes that follow a just-closed compound, up to the next command terminator.
// `2>&1` and a stderr-only redirect do not divert stdout. A pipe does.
function followingDiverts(command, i) {
  let j = i;
  let quote = null;
  while (j < command.length) {
    const c = command[j];
    if (quote) {
      if (quote === '"' && c === '\\') { j += 2; continue; }
      if (c === quote) quote = null;
      j += 1;
      continue;
    }
    if (c === '\\' && command[j + 1] === '\n') { j += 2; continue; }
    if (c === "'" || c === '"') { quote = c; j += 1; continue; }
    if (c === '\n' || c === ';') break;
    if (c === '&' && command[j + 1] === '&') break;
    if (c === '|' && command[j + 1] === '|') break;
    if (c === '|') return true;
    if (c === '&' && command[j + 1] !== '>' && command[j - 1] !== '>' && command[j - 1] !== '<') break;
    j += 1;
  }
  const { segs } = lex(command.slice(i, j));
  for (const seg of segs) if (stdoutDiverted(seg.words)) return true;
  return false;
}

// `<(read-back)` captures that command's stdout into a pipe. A `{ ... }`, `( ... )`, `if ... fi`, `case ... esac`, or
// `for`/`while`/`until ... done` applies a trailing `>`/`>>`/`&>` or pipe to every command
// inside it, including the read-back. Quoted mentions of these forms are not commands.
function readbackGroupLost(command) {
  const n = command.length;
  let i = 0;
  let quote = null;
  let cmdPos = true;
  const stack = [];
  const hidden = (text) => runsReadback(text) || readbackGroupLost(text) !== null;
  const opens = { if: 'if', for: 'loop', while: 'loop', until: 'loop', case: 'case' };
  const closes = { fi: 'if', done: 'loop', esac: 'case' };
  while (i < n) {
    const c = command[i];
    if (quote) {
      if (quote === '"' && c === '\\' && i + 1 < n) { i += 2; continue; }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '\\' && i + 1 < n) { i += 2; continue; }
    if (c === "'" || c === '"') { quote = c; cmdPos = false; i += 1; continue; }
    if (c === ' ' || c === '\t') { i += 1; continue; }
    if (c === '\n' || c === ';') { cmdPos = true; i += 1; continue; }
    if (c === '&' && command[i + 1] === '&') { cmdPos = true; i += 2; continue; }
    if (c === '|' && (command[i + 1] === '|' || command[i + 1] === '&')) { cmdPos = true; i += 2; continue; }
    if (c === '|') { cmdPos = true; i += 1; continue; }
    if (c === '&' && command[i + 1] !== '>') { cmdPos = true; i += 1; continue; }
    if (c === '<' && command[i + 1] === '(') {
      const close = matchParen(command, i + 1);
      if (close < 0) { i += 2; continue; }
      if (hidden(command.slice(i + 2, close))) return READBACK_LOST;
      cmdPos = false;
      i = close + 1;
      continue;
    }
    if (c === '{' && cmdPos) { stack.push({ kind: 'brace', bodyStart: i + 1 }); i += 1; continue; }
    if (c === '}' && cmdPos && stack.length && stack[stack.length - 1].kind === 'brace') {
      const top = stack.pop();
      if (hidden(command.slice(top.bodyStart, i)) && followingDiverts(command, i + 1)) return READBACK_LOST;
      cmdPos = false;
      i += 1;
      continue;
    }
    // A `( ... )` subshell takes a trailing redirect or pipe like any other compound.
    if (c === '(' && cmdPos) { stack.push({ kind: 'paren', bodyStart: i + 1 }); i += 1; continue; }
    if (c === ')' && stack.length && stack[stack.length - 1].kind === 'paren') {
      const top = stack.pop();
      if (hidden(command.slice(top.bodyStart, i)) && followingDiverts(command, i + 1)) return READBACK_LOST;
      cmdPos = stack.length > 0 && stack[stack.length - 1].kind === 'case'; // `(pattern)` of a case arm
      i += 1;
      continue;
    }
    // The `)` that ends a case pattern starts a command.
    if (c === ')' && stack.length && stack[stack.length - 1].kind === 'case') { cmdPos = true; i += 1; continue; }
    if (c === '{' || c === '}' || c === '(' || c === ')' || c === '<' || c === '>') { i += 1; continue; }
    const start = i;
    let w = '';
    while (i < n) {
      const d = command[i];
      if (d === '\\' && i + 1 < n) { w += command[i + 1]; i += 2; continue; }
      if (d === "'" || d === '"' || d === ' ' || d === '\t' || d === '\n' || d === ';' || d === '|' || d === '&' || d === '{' || d === '}' || d === '(' || d === ')' || d === '<' || d === '>') break;
      w += d;
      i += 1;
    }
    if (i === start) { i += 1; continue; }
    if (cmdPos && opens[w]) { stack.push({ kind: opens[w], bodyStart: w === 'case' ? start : i }); continue; }
    if (cmdPos && closes[w] && stack.length && stack[stack.length - 1].kind === closes[w]) {
      const top = stack.pop();
      if (hidden(command.slice(top.bodyStart, start)) && followingDiverts(command, i)) return READBACK_LOST;
      cmdPos = false;
      continue;
    }
    if (cmdPos && (w === 'then' || w === 'do' || w === 'else' || w === 'elif')) continue;
    if (!/^(?:&>>?|[0-9]*>>?|[0-9]*<|[0-9]*<>|<<<?)$/.test(w)) cmdPos = false;
  }
  return null;
}

// stdout of the read-back must land in the session. `2>&1` alone is not a diversion; a leading pipe is stdin.
// A bash/sh/zsh/dash -c string or an eval body is scanned the same way. Redirecting or piping that outer
// command diverts the read-back too. A shell -c of the read-back with no redirect still passes.
// A process substitution or a redirected/piped compound (`{...}`, `if/fi`, `for`/`while`/`until ... done`)
// diverts it even when the redirect is not on the read-back word itself.
function readbackDiversion(command, seen = new Set()) {
  if (seen.has(command)) return null;
  seen.add(command);
  const text = commandText(command);
  const grouped = readbackGroupLost(text);
  if (grouped) return grouped;
  const { segs, subs } = lex(text);
  for (const s of segs) {
    if (isReadbackInvocation(s.words)) {
      const readbackStdoutPiped = s.after === '|';
      if (readbackStdoutPiped || stdoutDiverted(s.words)) return READBACK_LOST;
    }
    const body = shellScriptBody(s.words);
    if (body && runsReadback(body)) {
      const shellStdoutPiped = s.after === '|';
      if (shellStdoutPiped || stdoutDiverted(s.words)) return READBACK_LOST;
      const inner = readbackDiversion(body, seen);
      if (inner) return inner;
    }
  }
  // A command substitution captures stdout, so a read-back inside one never reaches the session.
  if (subs.some(runsReadback)) return READBACK_LOST;
  return null;
}

// M2/C1: a literal-id terminal call needs a same-epoch read-back credential whose version still matches the live task.
function readbackProblems(ids, sid, env, problems, deps) {
  if (!sid) return; // no session id: a credential cannot be bound to it, so do not guess (fail-open, M2 is advisory until P1)
  const fresh = [];
  for (const id of new Set(ids)) {
    if (!ID26.test(id)) continue;
    let held = null;
    try { held = readback.hasCred(sid, id, env); } catch { continue; }
    if (held === null) { fresh.push(id); continue; }
    let shown = null;
    try { shown = (deps.showTask || readback.showTask)(id, { timeout: 3500 }); }
    catch (e) { shown = { ok: false, why: e.message }; }
    const showFailed = !shown || shown.ok !== true;
    if (showFailed) {
      problems.push(`有讀回憑據，但 fleet task show 失敗（${id}）。先跑 node scripts/pm-task-readback.js ${id}`);
      continue;
    }
    if (readback.version(shown.task) !== held) fresh.push(id);
  }
  if (fresh.length) {
    problems.push(`壓縮後尚未讀回當前版本（或讀回後單已變動）：${fresh.join('、')}。先跑 node scripts/pm-task-readback.js ${fresh.slice(0, readback.MAX_BATCH).join(' ')}（一次最多 8 張，只讀不寫）`);
  }
}

function readbackEnabled(env) {
  if (env.AUTOPILOT_PM_READBACK === '0') return false;
  if (env.AUTOPILOT_PM_READBACK === '1') return true;
  try {
    const file = configPath({ env });
    return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).pm_readback_required === true;
  } catch { return false; }
}

function decide(input, env, deps = {}) {
  const tool = input && input.tool_name;
  const ti = (input && input.tool_input) || {};
  const problems = [];
  if (typeof tool === 'string' && /^mcp__fleet__task_(cancel|accept|reject)$/.test(tool)) {
    const verb = tool.slice('mcp__fleet__task_'.length);
    ctxRaw = '';
    checkCall({
      verb, id: String(ti.task_id || ''), idDyn: false, note: ti.note ? String(ti.note) : '',
      successor: ti.successor, dropReason: ti.drop_reason, why: null,
    }, problems);
    if (readbackEnabled(env)) readbackProblems([String(ti.task_id || '')], input.session_id, env, problems, deps);
  } else if (tool === 'Bash' && typeof ti.command === 'string') {
    if (readbackEnabled(env)) {
      const lost = readbackDiversion(ti.command);
      if (lost) problems.push(lost);
    }
    if (!/fleet/.test(ti.command) || !/(cancel|accept|reject|\$)/.test(ti.command)) {
      return problems.length ? [...new Set(problems)] : null;
    }
    const found = [];
    scan(ti.command, {}, found);
    if (CALL_TEXT.test(ti.command) && SHELL_READER.test(ti.command)) found.push({ verb: '?', id: '', idDyn: true, note: null, why: 'string' });
    ctxRaw = ti.command;
    if (found.length > 1) problems.push(`一個指令內有 ${found.length} 個終態呼叫，只能一次一筆`);
    for (const c of found) checkCall(c, problems);
    if (readbackEnabled(env)) readbackProblems(found.map((c) => c.id), input.session_id, env, problems, deps);
  } else return null;
  if (!problems.length) return null;
  return [...new Set(problems)];
}

function enabled(env) {
  if (env.AUTOPILOT_PM_TERMINAL_GUARD === '0') return false;
  if (env.AUTOPILOT_PM_TERMINAL_GUARD === '1') return true;
  try {
    const file = configPath({ env });
    return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).pm_terminal_guard === true;
  } catch { return false; }
}

function main() {
  const env = process.env;
  if (!enabled(env)) return;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const problems = decide(input, env);
  if (!problems) return;
  process.stderr.write(
    `BLOCKED: fleet 終態呼叫（cancel／accept／reject）被擋，整批零筆寫入：${problems.join('；')}。`
    + '改成一次一筆、逐字寫出完整 26 碼單號的 CLI 或 MCP 呼叫；cancel 的 note 要有「殘餘:」逐項處置行。'
    + '先跑 node scripts/pm-task-readback.js <ids...>。\n'
  );
  process.exit(2);
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`pm-terminal-call-guard: ${e.message}\n`); }
}

module.exports = { decide, lex, terminalCall };
