#!/usr/bin/env node
/**
 * cn-cli-outbound-guard — PreToolUse/Bash (default-on)
 *
 * A Bash command that starts a cloud Chinese-provider CLI (kimi, qwen, qodercli, deepseek, ...; the family
 * test is cn-model-dispatch-gate's familyOf) must not carry host facts to it. The content that would be sent is
 * scanned: the whole command text (arguments, heredoc bodies, here-strings) plus every existing file the command
 * names (`< file`, `@file`, `--prompt-file f`, `cat f |`). Three classes are refused: an internal address
 * (RFC1918 / CGNAT, personal-data-patterns `private_ip`), a key or private-key path or block, and a host serial
 * number. The refusal never echoes the match. Dispatch scripts have their own clean-brief gate
 * (scripts/lib/cn-model-dispatch-gate.js); this closes the direct-CLI path (PM ruling 01M8JPXD5Y, 2026-11-29).
 *
 * Opt-out (tests only): AUTOPILOT_TEST_CN_GATE_OFF=1, the same switch the dispatch gate honors.
 */

'use strict';
require('./_shared/hook-log.js').armStats('cn-cli-outbound-guard', module);

const fs = require('fs');
const path = require('path');
const { gateHint } = require('./lib/gate-hint.js');

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const WRAPPERS = new Set(['env', 'sudo', 'nohup', 'time', 'timeout', 'command', 'exec', 'nice', 'stdbuf', 'npx', 'bunx', 'uvx']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
// Programs that only read or write files: a brace list in their arguments is a filename
// expansion, not a command. Anything else (including wrappers and shells) keeps splitting.
const LIST_ARG_PROGRAMS = new Set(['ls', 'cp', 'mv', 'rm', 'mkdir', 'rmdir', 'touch', 'cat', 'stat', 'du', 'wc', 'head', 'tail', 'diff', 'chmod']);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

const startsSubst = (cmd, i) => cmd[i] === '`' || (cmd[i] === '$' && cmd[i + 1] === '(');

/** The `$(...)` or backtick substitution at `i`: where its body starts, the body, and the index of its closer. */
function readSubst(cmd, i) {
  const tick = cmd[i] === '`';
  const from = i + (tick ? 1 : 2);
  let depth = 1;
  let quote = null;
  for (let j = from; j < cmd.length; j++) {
    const ch = cmd[j];
    if (ch === '\\' && quote !== "'") { j++; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (tick && ch === '`') return { from, body: cmd.slice(from, j), end: j };
    if (!tick && startsSubst(cmd, j)) { j = readSubst(cmd, j).end; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (tick) continue;
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return { from, body: cmd.slice(from, j), end: j };
  }
  return { from, body: cmd.slice(from), end: cmd.length - 1 };
}

/**
 * The commands a double-quoted substitution runs. A comment, a `case` pattern or an escaped backtick can make the end
 * or the quoting of the body wrong; then everything after the opener is cut at every operator, quotes ignored, so that
 * doubt blocks.
 */
function substSegments(cmd, sub) {
  if (!/#|\\`|\bcase\b/.test(sub.body)) return splitSegments(sub.body);
  return cmd.slice(sub.from).split(/[\n\r;|&`(){}]/).map((s) => s.replace(/^[\s\\]+/, '').trim()).filter(Boolean);
}

/**
 * A `{a,b,c}` brace list in the current segment is one word, not a command split, only when it is a plain
 * comma-separated word (no blanks or shell-significant characters) and the segment already has a program that
 * only takes file names: a `for` loop whose expanded names are all non-barred, or a LIST_ARG_PROGRAMS program.
 * Everything else (`env`, `timeout`, `set`, `bash`, an assignment, ...) keeps splitting.
 */
function isBraceListAsWord(cmd, i, cur) {
  const close = cmd.indexOf('}', i + 1);
  if (close === -1) return false;
  const inner = cmd.slice(i + 1, close);
  if (!inner.includes(',') || inner.length === 0) return false;
  if (/[\s'"`$;|&(){}]/.test(inner)) return false;
  const ws = words(cur);
  if (ws.length === 0) return false;
  // The raw word: a glued redirect (`2>/tmp/cat`) or an env assignment (`PAGER=/bin/cat`) basenames
  // to a LIST_ARG_PROGRAMS name, but the brace list still expands into a command that runs.
  if (LIST_ARG_PROGRAMS.has(ws[0])) return true;
  if (ws[0] !== 'for') return false;
  // `for m in <prefix>{a,b}<suffix>` expands each item into a word; a barred CLI name anywhere in the
  // expansion must still split so it is seen as a program. Judge by the basename of the joined name.
  const { familyOf, BARRED_FAMILIES } = require('../scripts/lib/cn-model-dispatch-gate.js');
  // The word carrying the '{' is the last whitespace-delimited token of cur; everything after its last
  // space is the prefix already typed before the brace.
  const lastSpace = Math.max(cur.lastIndexOf(' '), cur.lastIndexOf('\t'));
  const prefix = cur.slice(lastSpace + 1);
  const suffix = /^[^\s;|&`()'"]*/.exec(cmd.slice(close + 1))[0];
  return inner.split(',').every((item) => !BARRED_FAMILIES.includes(familyOf('', '', path.basename(prefix + item + suffix))));
}

/**
 * Split shell operators outside quotes; quoted text stays inside its segment. A substitution inside double quotes still
 * runs, so its commands are ADDED as segments; the split of the outer text is not changed by it.
 */
function splitSegments(cmd) {
  const out = [];
  const nested = [];
  let cur = '';
  let quote = null;
  let seen = -1;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '\\' && quote !== "'" && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
    if (quote === '"' && i > seen && startsSubst(cmd, i)) {
      const sub = readSubst(cmd, i);
      nested.push(...substSegments(cmd, sub));
      seen = sub.end;
    }
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '{' && isBraceListAsWord(cmd, i, cur)) {
      const close = cmd.indexOf('}', i + 1);
      cur += cmd.slice(i, close + 1);
      i = close;
      continue;
    }
    if ('\n\r;|&`(){}'.includes(ch)) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.concat(nested);
}

/** Whitespace split that keeps quoted spans whole; the quotes are removed. */
function words(seg) {
  const out = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (cur || has) out.push(cur); cur = ''; has = false; continue; }
    cur += ch;
  }
  if (cur || has) out.push(cur);
  return out;
}

/**
 * The command without heredoc bodies. A body is data fed to the command, not a command: its lines must not be read as
 * programs (a line that starts with a `.kimi-code` path used to look like starting the kimi CLI). The text that would be
 * SENT is still scanned whole by outboundText; this only decides which program runs. In doubt, keep the lines.
 */
function stripHeredocBodies(command) {
  const lines = command.split('\n');
  const out = [];
  const stack = [{ type: 'code', depth: 0 }];
  let queue = [];
  let noStrip = false;
  let logical = [];
  const isBlank = (c) => c === ' ' || c === '\t';
  const wordStart = (line, i) => i === 0 || isBlank(line[i - 1]) || '; & | ( )'.includes(line[i - 1]);
  const shellFeeds = (line) => /(?:^|[\s/|])(?:ba|z|da)?sh(?:\s|$)/.test(line);

  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx];
    let continuation = false;
    let outLine = line;
    let i = 0;
    while (i < line.length) {
      const top = stack[stack.length - 1];
      const ch = line[i];
      if (top.type === 'squote') {
        if (ch === "'") stack.pop();
        i++; continue;
      }
      if (top.type === 'ansi') {
        if (ch === '\\' && i + 1 < line.length) { i += 2; continue; }
        if (ch === '\\' && i + 1 === line.length) continuation = true;
        if (ch === "'") stack.pop();
        i++; continue;
      }
      if (top.type === 'arith') {
        if (ch === '\\' && i + 1 < line.length) { i += 2; continue; }
        if (ch === '\\' && i + 1 === line.length) continuation = true;
        if (ch === '(') { top.parens++; i++; continue; }
        if (ch === ')') {
          if (top.parens > 0) { top.parens--; i++; continue; }
          if (line[i + 1] === ')') { stack.pop(); i += 2; continue; }
          stack.pop(); i++; continue;
        }
        i++; continue;
      }
      // Backslash escapes the next char everywhere else.
      if (ch === '\\' && i + 1 < line.length) { i += 2; continue; }
      if (ch === '\\' && i + 1 === line.length) { continuation = true; i++; continue; }
      if (top.type === 'dquote') {
        if (ch === '"') { stack.pop(); i++; continue; }
        if (ch === '`') { stack.push({ type: 'backtick', depth: 0 }); i++; continue; }
        if (ch === '$' && line[i + 1] === '(') {
          if (line[i + 2] === '(') { stack.push({ type: 'arith', parens: 0 }); i += 3; }
          else { stack.push({ type: 'code', depth: 1, sub: true }); i += 2; }
          continue;
        }
        i++; continue;
      }
      // code or backtick
      if (top.type === 'backtick' && ch === '`') { stack.pop(); i++; continue; }
      if (ch === "'") { stack.push({ type: 'squote' }); i++; continue; }
      if (ch === '"') { stack.push({ type: 'dquote' }); i++; continue; }
      if (top.type === 'code' && ch === '`') { stack.push({ type: 'backtick', depth: 0 }); i++; continue; }
      if (ch === '$' && line[i + 1] === "'") { stack.push({ type: 'ansi' }); i += 2; continue; }
      if (ch === '$' && line[i + 1] === '(') {
        if (line[i + 2] === '(') { stack.push({ type: 'arith', parens: 0 }); i += 3; }
        else { stack.push({ type: 'code', depth: 1, sub: true }); i += 2; }
        continue;
      }
      if (ch === '#' && wordStart(line, i)) {
        outLine = line.slice(0, i) + line.slice(i).replace(/['"\\]/g, ' ');
        break;
      }
      if (ch === '<' && line[i + 1] === '<') {
        if (line[i + 2] === '<') { i += 3; continue; }
        let j = i + 2;
        let dash = false;
        if (line[j] === '-') { dash = true; j++; }
        while (j < line.length && isBlank(line[j])) j++;
        let delim = '';
        while (j < line.length) {
          const c = line[j];
          if (isBlank(c) || '; & | < > ( )'.includes(c)) break;
          if (c === "'") {
            j++;
            while (j < line.length && line[j] !== "'") { delim += line[j]; j++; }
            if (j < line.length) j++;
            continue;
          }
          if (c === '"') {
            j++;
            while (j < line.length && line[j] !== '"') {
              if (line[j] === '\\' && j + 1 < line.length) { delim += line[j + 1]; j += 2; }
              else { delim += line[j]; j++; }
            }
            if (j < line.length) j++;
            continue;
          }
          if (c === '\\') {
            if (j + 1 < line.length) { delim += line[j + 1]; j += 2; }
            else { j++; }
            continue;
          }
          delim += c; j++;
        }
        if (delim) queue.push({ delim, dash, opener: line });
        i = j; continue;
      }
      if (ch === '(' && line[i + 1] === '(' && wordStart(line, i)) {
        stack.push({ type: 'arith', parens: 0 }); i += 2; continue;
      }
      if (ch === '(') { top.depth++; i++; continue; }
      if (ch === ')') {
        if (top.depth > 1) top.depth--;
        else if (top.depth === 1 && top.type === 'code' && top.sub) stack.pop();
        else if (top.depth > 0) top.depth = 0;
        i++; continue;
      }
      i++;
    }
    out.push(outLine);
    idx++;
    logical.push(line);
    const top = stack[stack.length - 1];
    if (continuation || noStrip || queue.length === 0 || (top.type !== 'code' && top.type !== 'backtick')) {
      if (!continuation && (top.type === 'code' || top.type === 'backtick')) logical = [];
      continue;
    }
    const logicalText = logical.join('\n');
    logical = [];
    // Consume queued heredoc bodies in order.
    const segments = [];
    let start = idx;
    let foundAll = true;
    for (const h of queue) {
      let j = start;
      while (j < lines.length) {
        const cand = h.dash ? lines[j].replace(/^\t+/, '') : lines[j];
        if (cand === h.delim) break;
        j++;
      }
      if (j >= lines.length) { foundAll = false; break; }
      segments.push({ h, bodyStart: start, term: j });
      start = j + 1;
    }
    queue = [];
    if (!foundAll) {
      noStrip = true;
      continue;
    }
    for (const seg of segments) {
      if (shellFeeds(logicalText)) {
        const bodyLines = lines.slice(seg.bodyStart, seg.term);
        if (bodyLines.length) out.push(stripHeredocBodies(bodyLines.join('\n')));
        out.push(lines[seg.term]);
      }
    }
    idx = start;
  }
  return out.join('\n');
}

// A word is only the CLI when it names an executable: not a hidden directory (`.kimi-code`), and not a data or script
// file (`kimi-wire.jsonl`, `kimi_dump.py`); the barred CLIs (kimi, qwen, qodercli, deepseek, ...) have no extension.
const NOT_A_CLI_EXT_RE = /\.(?:jsonl?|log|txt|md|ya?ml|toml|csv|db|sqlite3?|py|js|mjs|cjs|ts|sh)$/i;
const isNonExecutableName = (base) => base.startsWith('.') || NOT_A_CLI_EXT_RE.test(base);

/** The first word that is the program: skip env assignments and wrapper words (and a duration after `timeout`). */
function programOf(ws) {
  let i = 0;
  while (i < ws.length) {
    const w = ws[i];
    if (ENV_ASSIGN_RE.test(w)) { i++; continue; }
    const base = path.basename(w);
    if (WRAPPERS.has(base)) {
      i++;
      while (i < ws.length && (ws[i].startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(ws[i]) || ENV_ASSIGN_RE.test(ws[i]))) i++;
      continue;
    }
    return { program: base, index: i };
  }
  return null;
}

// Fleet-Task 01M9QWZF9DYPS64AX8S8AX4BXN: on the build hosts /usr/local/sbin/ holds local root tools whose name merely
// contains a family token (`hangar-glm-switch`); only this exact absolute prefix with a hangar basename is a local
// tool. A bare name, a relative path, another directory, or another basename judges as before.
function isLocalHangarTool(token) {
  // Literal match on the raw word: the tool sits directly in /usr/local/sbin and its basename is a plain
  // hangar* name. No normalisation, so `..`, subdirectories, NUL, brace or glob forms never qualify.
  return /^\/usr\/local\/sbin\/hangar[A-Za-z0-9._-]*$/.test(token);
}

/** Barred-family CLI names found in the command, looking inside `bash -c '...'` too. */
function cnClis(command, depth = 0) {
  const { familyOf, BARRED_FAMILIES } = require('../scripts/lib/cn-model-dispatch-gate.js');
  const found = [];
  for (const seg of splitSegments(stripHeredocBodies(command))) {
    const ws = words(seg);
    const p = programOf(ws);
    if (!p || isNonExecutableName(p.program)) continue;
    if (isLocalHangarTool(ws[p.index])) continue;
    const family = familyOf(p.program);
    if (BARRED_FAMILIES.includes(family)) found.push({ program: p.program, family });
    else if (SHELLS.has(p.program) && depth < 3) {
      const c = ws.indexOf('-c', p.index + 1);
      if (c !== -1 && ws[c + 1]) found.push(...cnClis(ws[c + 1], depth + 1));
    }
  }
  return found;
}

/** The text a command would send: its own text plus every small existing file it names. */
function outboundText(command, cwd) {
  const parts = [command];
  const seen = new Set();
  for (const raw of command.split(/\s+/)) {
    let tok = raw.replace(/^[<>@'"`(]+|['"`;,)]+$/g, '').replace(/^--?[A-Za-z][\w-]*=/, '');
    if (!tok || tok.startsWith('-') || seen.has(tok)) continue;
    seen.add(tok);
    if (tok.startsWith('~/')) tok = path.join(process.env.HOME || '', tok.slice(2));
    const file = path.resolve(cwd || process.cwd(), tok);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size <= MAX_FILE_BYTES) parts.push(fs.readFileSync(file, 'utf8'));
    } catch { /* not a file */ }
  }
  return parts.join('\n');
}

const KEY_PATH_RE = /(?:\.ssh\/|\.gnupg\/|\/etc\/keys?\/|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|[\w./~-]+\.(?:pem|p12|pfx|ppk)\b|[\w./~-]+\.key\b|BEGIN [A-Z ]*PRIVATE KEY)/;

/** The leak classes present in `text`, by name only. */
function leakClasses(text) {
  const personal = require('../scripts/lib/personal-data-patterns.js');
  const classes = [];
  if (personal.findAll(text, ['private_ip']).length > 0) classes.push('internal_address');
  if (KEY_PATH_RE.test(text) || personal.findAll(text, ['secret']).length > 0) classes.push('key_path');
  if (personal.hasHostSerial(text)) classes.push('host_serial');
  // Host short names come from ~/.autopilot/leak-guard-hosts.json (AUTOPILOT_LEAK_GUARD_HOSTS); a missing list only warns,
  // an unreadable or malformed one must not stop the other three classes from working.
  try { if (personal.findAll(text, ['host']).length > 0) classes.push('host_name'); } catch { /* host list unusable */ }
  return classes;
}

/** -> null when allowed, else { family, program, classes }. */
function check(command, cwd) {
  const clis = cnClis(command);
  if (clis.length === 0) return null;
  const classes = leakClasses(outboundText(command, cwd));
  return classes.length ? { ...clis[0], classes } : null;
}

function main() {
  if (process.env.AUTOPILOT_TEST_CN_GATE_OFF === '1') process.exit(0);
  let input;
  try {
    const raw = readStdin();
    if (!raw.trim()) process.exit(0);
    input = JSON.parse(raw);
  } catch { process.exit(0); }
  if (input.tool_name && input.tool_name !== 'Bash') process.exit(0);
  const command = String((input.tool_input && input.tool_input.command) || '');
  if (!command.trim()) process.exit(0);

  let hit;
  try { hit = check(command, input.cwd); }
  catch (e) {
    process.stderr.write(`${require('./_shared/guard-progress.js').INCOMPLETE_REASON} [cn-cli-outbound-guard: ${e.message}]\n`);
    process.exit(2);
  }
  if (!hit) process.exit(0);
  process.stderr.write(
    `BLOCKED: 這個指令會把主機事實（${hit.classes.join('、')}）送給雲端中國供應商 CLI「${hit.program}」（${hit.family}）。`
    + '審查送件請改用 grok 或 claude-native；要用中國模型，只送去識別的乾淨稿，走 dispatch 腳本（01M8JPXD5Y）'
    + gateHint('把稿裡的內網位址、金鑰路徑、主機序號拿掉，或換成 grok／claude-native', 'hooks/README.md') + '\n'
  );
  process.exit(2);
}

if (require.main === module) main();

module.exports = { stripHeredocBodies, splitSegments, words, programOf, cnClis, outboundText, leakClasses, check };
