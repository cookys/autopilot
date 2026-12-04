#!/usr/bin/env node
/**
 * pm-intake-c — PreToolUse, PM seat only (default-on).
 *
 * Triggers when the tool is mcp__fleet__dispatch, mcp__fleet__reply or
 * mcp__fleet__task_comment and the text contains `ruling` or one of go / 凍結 /
 * 核准, when Bash runs `open-decision.js close`, and when Bash runs
 * `fleet task go <id> --scope <text>` (the compliance line must be inside
 * --scope; a bare sha is not exempt). There is no fleet task_go MCP tool.
 *
 * When `$PM_DECISION_GATE` is set (PM seat only), a `mcp__fleet__send`,
 * `mcp__fleet__reply`, or a Bash `fleet send` / `fleet reply` is normalized and
 * handed to that script (`send --meta <json>`, body on stdin) before the checks
 * below. Exit 3 denies with the script's stderr. Exit 0 continues. Anything else
 * fails open with one stderr line. Unset leaves this hook exactly as before.
 * The script is the only judge of the values; this file does not validate them.
 *
 * Plan text = message text plus `git -C $PM_PLAN_REPO show <sha>:<path>` for every
 * path@sha (`[\w./-]+@[0-9a-f]{7,40}`) in the message. A quoted ref that cannot
 * be read blocks.
 *
 * Scope tags come from the scope vocabulary table in `$PM_CONSTRAINTS_FILE`
 * (keywords, case-insensitive substring). For each constraint of a matching
 * scope, a `forbid` regex hit blocks unless the go text carries
 * `override:<constraint sha>:<operator answer id>`.
 *
 * `$PM_ANSWER_LOOKUP_BIN <id>` must print JSON
 * `{"exists":bool,"from_operator":bool,"question":"..."}`. The override counts
 * only when exists and from_operator are true and question contains that
 * constraint sha. A PM-origin id never counts.
 *
 * Matching scope with no forbid hit: the go must contain `<constraint id>: 符合`
 * or `<constraint id>: 不適用：<reason>`. A pasted receipt id does not pass.
 *
 * `$PM_CONSTRAINTS_FILE` unset or unreadable fails open: one patrol notice
 * (gate `pm-intake-c`), one stderr line, return null — no permissionDecision
 * and never "allow". Every other deny is unchanged (unreadable path@sha ref,
 * a forbid hit, missing compliance lines on a Bash close).
 *
 * Deny shape: permissionDecision "deny"; the reason names the constraint id, the
 * matched regex text, and the exact line to add. Fail-open on internal errors
 * (one stderr line, exit 0). A rule block is not fail-open.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolveFleetSeat } = require('./_shared/fleet-seat.js');

const GATE_TIMEOUT_MS = 5000;
const RECENT_TIMEOUT_MS = 3000;

if (require.main === module) require('./_shared/seat-cap.js').capSelf(__filename);
require('./_shared/hook-log.js').armStats('pm-intake-c', module);

const REF_RE = /[\w./-]+@([0-9a-f]{7,40})/gi;
const TOOLS = new Set(['mcp__fleet__dispatch', 'mcp__fleet__reply', 'mcp__fleet__task_comment']);

function messageText(input) {
  const name = input && input.tool_name;
  const toolInput = input && input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (name === 'Bash') return typeof toolInput.command === 'string' ? toolInput.command : '';
  const parts = [];
  for (const key of ['task', 'content', 'text', 'message', 'body']) {
    if (typeof toolInput[key] === 'string' && toolInput[key]) parts.push(toolInput[key]);
  }
  return parts.join('\n');
}

// Header lines are the leading `key: value` lines (task_id:, tag:). The body is the rest.
function splitHeader(text) {
  const lines = String(text).split('\n');
  const header = {};
  let i = 0;
  for (; i < lines.length; i++) {
    const m = /^\s*([a-z_]+):\s*(.*)$/i.exec(lines[i]);
    if (!m) { if (lines[i].trim() === '') continue; break; }
    header[m[1].toLowerCase()] = m[2].trim();
  }
  return { header, body: lines.slice(i).join('\n') };
}

const RULING_TAG = /^(ruling|go|裁定|核准|凍結)$/i;
const RULING_FIRST_LINE = /^\s*(ruling|go|核准|凍結)(?![a-z0-9])/i;

// Only an actual ruling triggers: an explicit `tag:` header decides alone (result/progress/question never
// trigger); with no tag header the first body line must open with ruling/go/核准/凍結. Mentioning the
// words inside a report does not trigger.
function triggered(input, text) {
  const name = input && input.tool_name;
  if (name === 'Bash') return /open-decision\.js\b[\s\S]*\bclose\b/.test(text);
  if (!TOOLS.has(name)) return false;
  const { header, body } = splitHeader(text);
  if (header.tag !== undefined) return RULING_TAG.test(header.tag);
  return RULING_FIRST_LINE.test(body);
}

function parseConstraints(raw) {
  const vocab = [];
  const lines = raw.split('\n');
  let inTable = false;
  for (const line of lines) {
    if (/^\|\s*scope\s*\|/i.test(line)) { inTable = true; continue; }
    if (inTable) {
      if (!line.startsWith('|')) { inTable = false; continue; }
      if (/^\|\s*-+/.test(line)) continue;
      const cells = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.length >= 2 && cells[0] && cells[0] !== 'scope') {
        vocab.push({
          scope: cells[0],
          keywords: cells[1].split(',').map((k) => k.trim()).filter(Boolean),
        });
      }
    }
  }
  const entries = [];
  let cur = null;
  for (const line of lines) {
    const head = line.match(/^###\s+(\S+)\s+(\S+)/);
    if (head) {
      if (cur) entries.push(cur);
      cur = { id: head[1], scope: head[2], ledger: '', forbid: '' };
      continue;
    }
    if (!cur) continue;
    const ledger = line.match(/^- ledger:\s*(\S+)/);
    if (ledger) cur.ledger = ledger[1];
    const scope = line.match(/^- scope:\s*(\S+)/);
    if (scope) cur.scope = scope[1];
    const forbid = line.match(/^- forbid:\s*`([^`]*)`/);
    if (forbid) cur.forbid = forbid[1];
  }
  if (cur) entries.push(cur);
  return { vocab, entries };
}

// ASCII keywords match at a word start (so `ui` does not match `guide`); CJK keywords match as substrings.
function keywordHit(hay, kw) {
  const k = kw.toLowerCase();
  if (/^[\x00-\x7f]+$/.test(k)) {
    const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![a-z0-9])${esc}`).test(hay);
  }
  return hay.includes(k);
}

function scopesIn(text, vocab) {
  const hay = text.toLowerCase();
  return vocab.filter((row) => row.keywords.some((kw) => keywordHit(hay, kw))).map((row) => row.scope);
}

function readRefs(message, repo) {
  const refs = [];
  const re = new RegExp(REF_RE.source, 'gi');
  let m;
  while ((m = re.exec(message))) {
    const token = m[0];
    const at = token.lastIndexOf('@');
    refs.push({ token, filePath: token.slice(0, at), sha: token.slice(at + 1) });
  }
  if (refs.length === 0) return { text: '', error: null };
  if (!repo) return { text: '', error: refs[0].token };
  let extra = '';
  for (const ref of refs) {
    const child = spawnSync('git', ['-C', repo, 'show', `${ref.sha}:${ref.filePath}`], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 1024 * 1024,
    });
    if (child.status !== 0 || child.error) return { text: extra, error: ref.token };
    extra += `\n${child.stdout || ''}`;
  }
  return { text: extra, error: null };
}

function lookup(bin, id) {
  const child = spawnSync(bin, [id], { encoding: 'utf8', timeout: 2000, maxBuffer: 256 * 1024 });
  if (child.error || child.status !== 0) throw new Error(`answer lookup failed for ${id}`);
  const parsed = JSON.parse(child.stdout);
  return {
    exists: parsed.exists === true,
    from_operator: parsed.from_operator === true,
    question: typeof parsed.question === 'string' ? parsed.question : '',
  };
}

function overrideOk(message, ledger, bin, cache) {
  const re = new RegExp(`override:${ledger}:(\\S+)`, 'g');
  let m;
  while ((m = re.exec(message))) {
    const id = m[1];
    if (!cache.has(id)) cache.set(id, lookup(bin, id));
    const row = cache.get(id);
    if (row.exists && row.from_operator && row.question.includes(ledger)) return true;
  }
  return false;
}

function compliant(message, id) {
  const re = new RegExp(`${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*(?:符合|不適用：\\S+)`);
  return re.test(message);
}

// Same line `compliant` detects (`<id>: 符合` / `<id>: 不適用：…`), plus the
// pin wording the PM writes into --scope (`約束符合: …`).
function scopeHasComplianceLine(text) {
  const s = String(text);
  if (compliant(s, '約束符合')) return true;
  if (/約束符合\s*:/.test(s)) return true;
  const re = /(\S+)\s*:\s*(?:符合|不適用：\S+)/g;
  let m;
  while ((m = re.exec(s))) {
    if (compliant(s, m[1])) return true;
  }
  return false;
}

// Unquoted command boundaries. A `fleet task go` inside quotes is not a command.
function splitShellSegments(command) {
  const segments = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote) {
      cur += c;
      if (c === '\\' && quote === '"' && i + 1 < command.length) {
        cur += command[i + 1];
        i += 1;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '\\' && i + 1 < command.length) {
      cur += command[i + 1];
      i += 1;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '\n' || c === ';' || c === '(') { segments.push(cur); cur = ''; continue; }
    if ((c === '&' && command[i + 1] === '&') || (c === '|' && command[i + 1] === '|')) {
      segments.push(cur);
      cur = '';
      i += 1;
      continue;
    }
    if (c === '|') { segments.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (quote) throw new Error('unclosed quote');
  segments.push(cur);
  return segments;
}

function shellWords(segment) {
  const words = [];
  let word = '';
  let quote = null;
  let started = false;
  const flush = () => {
    if (!started) return;
    words.push(word);
    word = '';
    started = false;
  };
  for (let i = 0; i < segment.length; i += 1) {
    const c = segment[i];
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < segment.length) {
        word += segment[i + 1];
        i += 1;
        continue;
      }
      if (c === quote) { quote = null; continue; }
      word += c;
      continue;
    }
    if (c === '\\' && i + 1 < segment.length) {
      started = true;
      word += segment[i + 1];
      i += 1;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; started = true; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { flush(); continue; }
    if (c === ')') { flush(); continue; }
    started = true;
    word += c;
  }
  if (quote) throw new Error('unclosed quote');
  flush();
  return words;
}

// Scope strings of real `fleet task go` commands. Missing --scope is ''.
function taskGoScopes(command) {
  const scopes = [];
  for (const segment of splitShellSegments(command)) {
    const words = shellWords(segment);
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i += 1;
    while (i < words.length && (words[i] === 'env' || words[i] === 'command')) {
      i += 1;
      if (words[i] === '--') i += 1;
      while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i += 1;
    }
    const cmd = words[i];
    if (!cmd || !(cmd === 'fleet' || cmd.endsWith('/fleet'))) continue;
    if (words[i + 1] !== 'task' || words[i + 2] !== 'go') continue;
    i += 3;
    let scope = null;
    for (; i < words.length; i += 1) {
      const w = words[i];
      if (w === '--') break;
      if (w === '--scope') {
        if (i + 1 >= words.length) throw new Error('missing --scope value');
        scope = words[i + 1];
        i += 1;
        continue;
      }
      if (w.startsWith('--scope=')) {
        scope = w.slice('--scope='.length);
      }
    }
    scopes.push(scope == null ? '' : scope);
  }
  return scopes;
}

function taskGoDecision(input) {
  if (!input || input.tool_name !== 'Bash') return null;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (typeof toolInput.command !== 'string') return null;
  if (!toolInput.command.includes('fleet')) return null;
  let scopes;
  try {
    scopes = taskGoScopes(toolInput.command);
  } catch (err) {
    process.stderr.write(`pm-intake-c: fail-open: ${err && err.message}\n`);
    return null;
  }
  if (scopes.length === 0) return null;
  for (const scope of scopes) {
    if (scopeHasComplianceLine(scope)) continue;
    return deny('fleet task go 的 --scope 少了約束符合行。請把這一行寫進 --scope 文字（可寫成 `<sha> 約束符合: …`，裸 sha 不算），這樣才會出現在 `fleet task approvals ... --json` 的 scope。');
  }
  return null;
}

function deny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

// Missing or unreadable constraints are fail-open: a patrol notice, one stderr line, no decision.
function noteConstraintsFailOpen(reason) {
  try {
    const agg = require('./stop-aggregator-lib.js');
    const file = agg.patrolPath(process.env);
    if (file) {
      agg.appendRow(file, {
        ts: new Date().toISOString(),
        gate: 'pm-intake-c',
        seat: agg.seatOf(process.env),
        task_id: null,
        reason,
        kind: 'fail_open',
      });
    }
  } catch { /* a notice must never throw */ }
  process.stderr.write(`pm-intake-c: fail-open: ${reason}\n`);
}

function firstString(obj, keys) {
  for (const key of keys) {
    if (typeof obj[key] === 'string') return obj[key];
  }
  return '';
}

function markerValues(content) {
  const out = { ref: null, evidence: null, disposition: null };
  const re = /\[(ref|evidence|disposition):([^\s\]]+)\]/g;
  let m;
  while ((m = re.exec(content))) {
    if (out[m[1]] === null) out[m[1]] = m[2];
  }
  return out;
}

function skipParen(s, i) {
  let depth = 0;
  let q = null;
  for (; i < s.length; i += 1) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = null; continue; }
    if (q === '"') {
      if (c === '\\') { i += 1; continue; }
      if (c === '"') q = null;
      continue;
    }
    if (c === "'") { q = "'"; continue; }
    if (c === '"') { q = '"'; continue; }
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth === 0) return { end: i + 1, closed: true }; }
  }
  return { end: s.length, closed: false };
}

// Static words of one shell command string. A `$`, backtick, heredoc, stdin pipe
// or input redirect marks the fleet body unresolved; it does not decide whether a
// marker value is valid. Subshells and command substitutions are scanned too.
// Unquoted then/do/else/{ and the command-position prefixes if/while/until/elif/
// time/command/! are syntax, not the command name.
// Output redirections and their targets are not message words.
// `command` and its `--` are stripped with assignments in classifyFleet, in any
// order. They are not syntax words here, so `command --` stays paired.
const FLEET_LEADING = new Set(['then', 'do', 'else', '{', 'if', 'while', 'until', 'elif', 'time', '!']);

function mentionsFleetCall(text) {
  return /(^|[^A-Za-z0-9_/])fleet[ \t]+(send|reply)([^A-Za-z0-9_]|$)/.test(text);
}

function pushUnresolvedRaw(calls, text) {
  if (!mentionsFleetCall(text)) return;
  const reply = /(^|[^A-Za-z0-9_/])fleet[ \t]+reply([^A-Za-z0-9_]|$)/.test(text);
  const send = /(^|[^A-Za-z0-9_/])fleet[ \t]+send([^A-Za-z0-9_]|$)/.test(text);
  calls.push({
    tool: send || !reply ? 'send' : 'reply',
    fyi: false,
    to: null,
    messageId: null,
    content: '',
    unresolved: true,
  });
}

// Heredoc bodies are data. Only unquoted expansions run: $(...), ${...}, and backticks.
// A literal `fleet send` line in the body is not an execution.
function scanUnparsedExpansions(calls, text) {
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue; }
    if (text[i] === '`') {
      const start = i + 1;
      i += 1;
      while (i < text.length && text[i] !== '`') {
        if (text[i] === '\\') i += 2;
        else i += 1;
      }
      pushUnresolvedRaw(calls, text.slice(start, i));
      if (i < text.length) i += 1;
      continue;
    }
    if (text[i] === '$' && text[i + 1] === '(') {
      const span = skipParen(text, i + 1);
      pushUnresolvedRaw(calls, text.slice(i + 2, span.closed ? span.end - 1 : span.end));
      i = span.end;
      continue;
    }
    if (text[i] === '$' && text[i + 1] === '{') {
      const start = i + 1;
      let depth = 0;
      i += 1;
      while (i < text.length) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') {
          depth -= 1;
          if (depth === 0) { i += 1; break; }
        }
        i += 1;
      }
      pushUnresolvedRaw(calls, text.slice(start, i));
      continue;
    }
    i += 1;
  }
}

function parseFleetCalls(command) {
  const calls = [];
  const words = [];
  let word = '';
  let wordDynamic = false;
  let wordQuoted = false;
  let quote = null;
  let piped = false;
  let heredoc = false;
  let redirect = false;
  let commandPosition = true;
  let subshell = 0;
  let expectRedirectTarget = false;
  const heredocDelims = [];
  let i = 0;

  const flushWord = () => {
    if (word === '' && !wordDynamic) {
      if (wordQuoted) {
        wordQuoted = false;
        if (expectRedirectTarget) expectRedirectTarget = false;
        else commandPosition = false;
      }
      return;
    }
    const text = word;
    const dynamic = wordDynamic;
    const quoted = wordQuoted;
    word = '';
    wordDynamic = false;
    wordQuoted = false;
    if (expectRedirectTarget) {
      expectRedirectTarget = false;
      return;
    }
    if (commandPosition && !dynamic && !quoted && FLEET_LEADING.has(text)) return;
    words.push({ text, dynamic });
    commandPosition = false;
  };
  const finish = (nextPiped) => {
    const unclosed = quote !== null;
    flushWord();
    const call = classifyFleet(words, { piped, heredoc, redirect, unclosed });
    if (call) calls.push(call);
    words.length = 0;
    quote = null;
    heredoc = false;
    redirect = false;
    piped = nextPiped;
    commandPosition = true;
    expectRedirectTarget = false;
  };
  const markDynamic = () => { wordDynamic = true; };
  const takeParenSubst = () => {
    const open = i;
    const span = skipParen(command, i);
    const inner = command.slice(open + 1, span.closed ? span.end - 1 : span.end);
    if (inner) calls.push(...parseFleetCalls(inner));
    i = span.end;
  };
  // ${...} is not parsed. A fleet call in the raw text is unresolved, not skipped.
  const takeBraceExpansion = () => {
    const start = i;
    let depth = 0;
    while (i < command.length) {
      if (command[i] === '{') depth += 1;
      else if (command[i] === '}') {
        depth -= 1;
        if (depth === 0) { i += 1; break; }
      }
      i += 1;
    }
    pushUnresolvedRaw(calls, command.slice(start, i));
  };
  const takeProcessSubst = () => {
    const open = i;
    const span = skipParen(command, i);
    const inner = command.slice(open + 1, span.closed ? span.end - 1 : span.end);
    pushUnresolvedRaw(calls, inner);
    i = span.end;
  };
  const takeBacktick = () => {
    i += 1;
    const start = i;
    while (i < command.length && command[i] !== '`') i += 1;
    const inner = command.slice(start, i);
    if (inner) calls.push(...parseFleetCalls(inner));
    if (i < command.length) i += 1;
  };
  // A heredoc body begins at the newline, so later commands on the introducer
  // line stay commands. Bodies are read in the order the operators appeared.
  const consumeHeredocBodies = (from) => {
    let j = from;
    for (const delim of heredocDelims) {
      const body = [];
      while (j < command.length) {
        const nl = command.indexOf('\n', j);
        const raw = command.slice(j, nl < 0 ? command.length : nl);
        const line = delim.stripTabs ? raw.replace(/^\t+/, '') : raw;
        if (line === delim.text) { j = nl < 0 ? command.length : nl + 1; break; }
        body.push(raw);
        if (nl < 0) { j = command.length; break; }
        j = nl + 1;
      }
      if (!delim.literal) scanUnparsedExpansions(calls, body.join('\n'));
    }
    heredocDelims.length = 0;
    return j;
  };

  while (i < command.length) {
    const c = command[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (c === '\\' && i + 1 < command.length) {
        const nxt = command[i + 1];
        if ("$`\"\\\n".includes(nxt)) {
          if (nxt !== '\n') word += nxt;
          i += 2;
          continue;
        }
      }
      if (c === '"') { quote = null; i += 1; continue; }
      if (c === '`') {
        markDynamic();
        takeBacktick();
        continue;
      }
      if (c === '$') {
        markDynamic();
        i += 1;
        if (command[i] === '(') takeParenSubst();
        else if (command[i] === '{') takeBraceExpansion();
        else {
          while (i < command.length && /[A-Za-z0-9_]/.test(command[i])) i += 1;
        }
        continue;
      }
      word += c;
      i += 1;
      continue;
    }
    if (c === '\\' && i + 1 < command.length) {
      if (command[i + 1] === '\n') { i += 2; continue; }
      word += command[i + 1];
      i += 2;
      continue;
    }
    if (c === "'") { quote = "'"; wordQuoted = true; i += 1; continue; }
    if (c === '"') { quote = '"'; wordQuoted = true; i += 1; continue; }
    if (c === '`') {
      markDynamic();
      takeBacktick();
      continue;
    }
    if (c === '$') {
      markDynamic();
      i += 1;
      if (command[i] === '(') takeParenSubst();
      else if (command[i] === '{') takeBraceExpansion();
      else {
        while (i < command.length && /[A-Za-z0-9_]/.test(command[i])) i += 1;
      }
      continue;
    }
    if (c === '(' && word === '' && expectRedirectTarget) {
      expectRedirectTarget = false;
      takeParenSubst();
      continue;
    }
    if (c === '(' && commandPosition && word === '') {
      subshell += 1;
      i += 1;
      continue;
    }
    if (c === ')' && subshell > 0) {
      flushWord();
      finish(false);
      subshell -= 1;
      i += 1;
      continue;
    }
    if (c === '<') {
      flushWord();
      if (command[i + 1] === '(') {
        i += 1;
        takeProcessSubst();
        continue;
      }
      if (command[i + 1] === '<' && command[i + 2] !== '<') {
        heredoc = true;
        let j = i + 2;
        const stripTabs = command[j] === '-';
        if (stripTabs) j += 1;
        while (j < command.length && /[ \t]/.test(command[j])) j += 1;
        let delim = '';
        let literal = false;
        if (command[j] === "'" || command[j] === '"') {
          const q = command[j];
          literal = q === "'";
          j += 1;
          while (j < command.length && command[j] !== q) { delim += command[j]; j += 1; }
          if (j < command.length) j += 1;
        } else {
          while (j < command.length && !/[\s|&;()<>]/.test(command[j])) { delim += command[j]; j += 1; }
        }
        heredocDelims.push({ text: delim, stripTabs, literal });
        i = j;
        continue;
      }
      redirect = true;
      if (command[i + 1] === '<') i += 2;
      else i += 1;
      continue;
    }
    if (c === '>') {
      if (command[i + 1] === '(' && word === '') {
        flushWord();
        i += 1;
        takeProcessSubst();
        continue;
      }
      if (!wordQuoted && !wordDynamic && /^\d+$/.test(word)) word = '';
      else flushWord();
      i += 1;
      if (command[i] === '>' || command[i] === '&' || command[i] === '|') i += 1;
      expectRedirectTarget = true;
      continue;
    }
    if (c === '\n' && heredocDelims.length) {
      i = consumeHeredocBodies(i + 1);
      finish(false);
      continue;
    }
    if (c === '\n' || c === ';') { finish(false); i += 1; continue; }
    if (c === '&') {
      if (command[i + 1] === '&') { finish(false); i += 2; continue; }
      if (command[i + 1] === '>') {
        flushWord();
        i += 2;
        if (command[i] === '>') i += 1;
        expectRedirectTarget = true;
        continue;
      }
      finish(false);
      i += 1;
      continue;
    }
    if (c === '|') {
      if (command[i + 1] === '|') { finish(false); i += 2; continue; }
      finish(true);
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { flushWord(); i += 1; continue; }
    if (c === '#' && word === '') {
      while (i < command.length && command[i] !== '\n') i += 1;
      continue;
    }
    word += c;
    i += 1;
  }
  finish(false);
  return calls;
}

function classifyFleet(words, flags) {
  let i = 0;
  let fyi = false;
  const takeAssign = () => {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i].text)) {
      if (!words[i].dynamic) {
        const eq = words[i].text.indexOf('=');
        if (words[i].text.slice(0, eq) === 'FLEET_FYI' && words[i].text.slice(eq + 1) === '1') fyi = true;
      }
      i += 1;
    }
  };
  // Assignments, `env`, and `command` / `command --` may mix. Stop at the real command.
  for (;;) {
    takeAssign();
    const w = words[i];
    if (w && !w.dynamic && w.text === 'env') { i += 1; continue; }
    if (w && !w.dynamic && w.text === 'command') {
      i += 1;
      if (words[i] && !words[i].dynamic && words[i].text === '--') i += 1;
      continue;
    }
    break;
  }
  const cmd = words[i];
  if (!cmd || cmd.dynamic) return null;
  if (!(cmd.text === 'fleet' || cmd.text.endsWith('/fleet'))) return null;
  const sub = words[i + 1];
  if (!sub || sub.dynamic || (sub.text !== 'send' && sub.text !== 'reply')) return null;
  const tool = sub.text;
  i += 2;
  const bools = tool === 'send' ? new Set(['--force-new', '--expects-reply', '--as-cli']) : new Set(['--as-cli']);
  const valued = tool === 'send' ? new Set(['--priority', '--executors']) : new Set(['--priority']);
  const positionals = [];
  let grammarBad = false;
  for (; i < words.length; i += 1) {
    const w = words[i];
    if (!w.dynamic && w.text === '--') { positionals.push(...words.slice(i + 1)); break; }
    if (!w.dynamic && w.text.startsWith('-') && w.text.length > 1) {
      if (bools.has(w.text)) continue;
      if (valued.has(w.text)) {
        i += 1;
        if (i >= words.length) grammarBad = true;
        continue;
      }
      grammarBad = true;
      continue;
    }
    positionals.push(w);
  }
  const head = positionals[0];
  const bodyWords = positionals.slice(1);
  const headText = head && !head.dynamic ? head.text : null;
  const unresolved = flags.piped || flags.heredoc || flags.redirect || flags.unclosed || grammarBad || bodyWords.some((w) => w.dynamic);
  return {
    tool,
    fyi,
    to: tool === 'send' ? headText : null,
    messageId: tool === 'reply' ? headText : null,
    content: bodyWords.map((w) => w.text).join(' '),
    unresolved,
  };
}

let recentCache = null;
function senderOf(messageId) {
  if (!messageId) return null;
  if (!recentCache) {
    const bin = process.env.PM_FLEET_BIN || 'fleet';
    const r = spawnSync(bin, ['recent', '--json'], { encoding: 'utf8', timeout: RECENT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
    recentCache = [];
    if (!r.error && r.status === 0) {
      try {
        const parsed = JSON.parse(r.stdout);
        if (parsed && Array.isArray(parsed.messages)) recentCache = parsed.messages;
      } catch { /* not found → to null */ }
    }
  }
  const hit = recentCache.find((m) => m && m.message_id === messageId);
  return hit && typeof hit.from === 'string' ? hit.from : null;
}

function unresolvedLogPath() {
  if (process.env.PM_UNRESOLVED_BODY_LOG) return process.env.PM_UNRESOLVED_BODY_LOG;
  const base = process.env.XDG_STATE_HOME || path.join(process.env.HOME || '.', '.local', 'state');
  return path.join(base, 'autopilot', 'unresolved-body.jsonl');
}

function logUnresolved(input, call, command) {
  const row = {
    ts: new Date().toISOString(),
    event: 'unresolved_body',
    session_id: input && input.session_id ? input.session_id : null,
    tool: call.tool,
    to: call.to,
    command_sha256: crypto.createHash('sha256').update(String(command)).digest('hex'),
  };
  const file = unresolvedLogPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

function gateMeta(call) {
  const marks = markerValues(call.content);
  return {
    tool: call.tool,
    to: call.to,
    content: call.content,
    fyi: call.fyi === true,
    ref: marks.ref,
    evidence: marks.evidence,
    disposition: marks.disposition,
  };
}

function runSendGate(meta) {
  const script = process.env.PM_DECISION_GATE;
  if (!script || !fs.existsSync(script)) {
    process.stderr.write(`pm-intake-c: fail-open: decision gate missing: ${script || '(unset)'}\n`);
    return null;
  }
  const args = [script, 'send', '--meta', JSON.stringify(meta)];
  if (process.env.PM_DECISION_OPS_LOG) args.push('--ops-log', process.env.PM_DECISION_OPS_LOG);
  if (meta.ref) args.push('--ref', meta.ref);
  const r = spawnSync('python3', args, {
    input: meta.content,
    encoding: 'utf8',
    timeout: GATE_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  if (r.error) {
    const why = r.error.code === 'ETIMEDOUT' ? `timeout > ${GATE_TIMEOUT_MS}ms` : r.error.message;
    process.stderr.write(`pm-intake-c: fail-open: decision gate ${why}\n`);
    return null;
  }
  if (r.status === 0) return null;
  if (r.status === 3) return deny(String(r.stderr || '').replace(/\n$/, ''));
  process.stderr.write(`pm-intake-c: fail-open: decision gate exit ${r.status === null ? `signal ${r.signal}` : r.status}\n`);
  return null;
}

// PM seat + PM_DECISION_GATE only. Returns a deny, or null to continue.
function decisionGate(input) {
  if (!process.env.PM_DECISION_GATE) return null;
  recentCache = null;
  const name = input && input.tool_name;
  const ti = input && input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  let calls = [];
  let command = null;
  if (name === 'mcp__fleet__send' || name === 'mcp__fleet__reply') {
    const tool = name === 'mcp__fleet__send' ? 'send' : 'reply';
    calls = [{
      tool,
      fyi: ti.fyi === true,
      to: tool === 'send' && typeof ti.to === 'string' ? ti.to : null,
      messageId: tool === 'reply' && typeof ti.message_id === 'string' ? ti.message_id : null,
      content: firstString(ti, ['content', 'text', 'message', 'body']),
      unresolved: false,
    }];
  } else if (name === 'Bash' && typeof ti.command === 'string') {
    command = ti.command;
    calls = parseFleetCalls(command);
  } else return null;
  for (const call of calls) {
    if (call.tool === 'reply') call.to = senderOf(call.messageId);
    if (call.unresolved) {
      logUnresolved(input, call, command);
      continue;
    }
    const decision = runSendGate(gateMeta(call));
    if (decision) return decision;
  }
  return null;
}

function evaluate(input) {
  if (resolveFleetSeat(input) !== 'pm') return null;
  const taskGo = taskGoDecision(input);
  if (taskGo) return taskGo;
  const gated = decisionGate(input);
  if (gated) return gated;
  const message = messageText(input);
  if (!triggered(input, message)) return null;
  const file = process.env.PM_CONSTRAINTS_FILE;
  if (!file) {
    noteConstraintsFailOpen('PM_CONSTRAINTS_FILE 沒設，無法檢查操作員約束，這次 ruling/go 不擋。');
    return null;
  }
  let constraintsText;
  try {
    constraintsText = fs.readFileSync(file, 'utf8');
  } catch (err) {
    noteConstraintsFailOpen(`PM_CONSTRAINTS_FILE 讀不到（${file}：${err && err.code}），無法檢查操作員約束，這次 ruling/go 不擋。`);
    return null;
  }
  const parsed = parseConstraints(constraintsText);
  const fetched = readRefs(message, process.env.PM_PLAN_REPO || '');
  if (fetched.error) {
    return deny(`引用的 path@sha 讀不到：${fetched.error}。請改成這個 repo 裡讀得到的 path@sha。`);
  }
  const plan = `${splitHeader(message).body}\n${fetched.text}`;
  const scopes = new Set(scopesIn(plan, parsed.vocab));
  const bin = process.env.PM_ANSWER_LOOKUP_BIN || '';
  const cache = new Map();
  const forbidHits = [];
  const missing = [];
  for (const entry of parsed.entries) {
    if (!scopes.has(entry.scope)) continue;
    let matched = null;
    if (entry.forbid) {
      const re = new RegExp(entry.forbid, 'i');
      matched = plan.match(re);
    }
    if (matched) {
      if (bin && overrideOk(message, entry.ledger, bin, cache)) continue;
      forbidHits.push(`約束 ${entry.id} 的禁止模式 \`${entry.forbid}\` 命中「${matched[0]}」。要放行請在 go 加上這一行：override:${entry.ledger}:<operator answer id>`);
      continue;
    }
    if (!compliant(message, entry.id)) missing.push(entry.id);
  }
  // Only a forbid hit blocks, and every hit is listed at once. A scope-matched entry with no forbid hit needs only the
  // compliance line, which the hook fills in itself (MCP message tools; a Bash close cannot be rewritten, so it lists the lines).
  if (forbidHits.length) return deny(forbidHits.join('\n'));
  if (missing.length === 0) return null;
  const lines = missing.map((id) => `${id}: 符合(hook 代填)`);
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const field = input.tool_name === 'Bash' ? null : ['content', 'text', 'message', 'body', 'task'].find((k) => typeof toolInput[k] === 'string' && toolInput[k]);
  if (!field) return deny(`go 少了約束符合行，請一次補齊：\n${lines.join('\n')}`);
  auditFill(input, missing);
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...toolInput, [field]: `${toolInput[field]}\n${lines.join('\n')}` },
    },
  };
}

function auditFill(input, ids) {
  try {
    const dir = process.env.PM_INTAKE_AUDIT_DIR || require('path').join(process.env.HOME || '.', '.autopilot', 'pm-intake-c');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(require('path').join(dir, 'autofill.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), tool: input.tool_name, session: input.session_id || null, filled: ids })}\n`);
  } catch { /* audit is best-effort; the fill itself still happens */ }
}

function main() {
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const out = evaluate(input && typeof input === 'object' ? input : {});
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    process.stderr.write(`pm-intake-c: fail-open: ${err && err.message}\n`);
  }
}

if (require.main === module) main();

module.exports = { evaluate, parseConstraints, parseFleetCalls, gateMeta };
