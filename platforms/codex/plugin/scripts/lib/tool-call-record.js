'use strict';

// Per-tool-call rows from a disposable Claude CLI transcript — the same
// projects/*/<sessionId>.jsonl source per-request-tokens.js reads, read a
// second time before the config dir is reaped (no interception layer).
// Output objects have exactly six keys: tool, command, exit_code, output_chars,
// host, isolated. A tool_use whose tool_result never arrived (engine killed,
// timed out, or the last call still pending) has exit_code and output_chars
// null — null means no result was received, never success. exit_code reads a
// leading "Exit code N" for Bash only; other tools' results may start with
// those words without being an exit signal. Tool output content, prompts and
// model replies are never copied — only char counts. Before the redactor runs,
// two known literal prefixes are swapped away: the dispatch worktree path
// becomes "." and the worker home becomes "~" (random path segments there
// otherwise trip the base64 rule and the whole path is unreadable). Commands
// pass the ar-redact-rules redactor before they are truncated. Node built-ins
// only.

const fs = require('fs');
const path = require('path');
const os = require('os');

const SESSION_RE = /^[A-Za-z0-9._-]{1,80}$/;
const MAX_ROWS = 5000;
const COMMAND_MAX = 300;
const KEYS = ['tool', 'command', 'exit_code', 'output_chars', 'host', 'isolated'];

const { redactText } = require('./ar-redact-rules');

const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

// "Exit code N" prefix of a Bash tool_result — the only exit-code signal in the transcript.
const EXIT_CODE_RE = /^Exit code (\d+)/;

// The text a tool_result's content starts with: the string itself, or the first
// text block of an array content. Non-string / other shapes yield ''.
function resultHead(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') return block.text;
    }
  }
  return '';
}

// Char count of a tool_result's content: a string counts its length; an array
// sums the text blocks; every other shape counts 0. Content itself is never returned.
function outputChars(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let n = 0;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') n += block.text.length;
    }
    return n;
  }
  return 0;
}

// A prefix occurrence only counts at a boundary: the char right after it is a
// path separator, whitespace, a quote or end-of-string. "<prefix>-other" stays.
function isSwapBoundary(ch) {
  return ch === '' || ch === '/' || ch === '"' || ch === "'" || /\s/.test(ch);
}

// Literal replacement of every boundary occurrence of `from` with `to`. No
// wildcards, no pattern matching — a plain string scan.
function swapPrefix(raw, from, to) {
  if (typeof from !== 'string' || !from) return raw;
  let out = '';
  let i = 0;
  for (;;) {
    const j = raw.indexOf(from, i);
    if (j === -1) return out + raw.slice(i);
    out += raw.slice(i, j);
    const after = j + from.length;
    if (isSwapBoundary(raw.charAt(after))) out += to;
    else out += from;
    i = after;
  }
}

// The two known literal prefixes (worktree -> ".", worker home -> "~"), longer
// first so a home nested under the worktree — or the reverse — does not shadow
// the other. Empty values swap nothing.
function swapKnownPrefixes(raw, worktree, home) {
  const subs = [
    [worktree, '.'],
    [home, '~'],
  ].filter(([from]) => typeof from === 'string' && from !== '')
    .sort((a, b) => b[0].length - a[0].length);
  let out = raw;
  for (const [from, to] of subs) out = swapPrefix(out, from, to);
  return out;
}

// The command column: Bash takes input.command; other tools take input.file_path,
// then input.pattern; when neither exists the tool name stands alone. The known
// path prefixes are swapped first, then the string is redacted and truncated to
// COMMAND_MAX.
function commandFor(name, input, worktree = '', home = '') {
  let raw = name;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    if (name === 'Bash' && typeof input.command === 'string') raw = input.command;
    else if (typeof input.file_path === 'string') raw = input.file_path;
    else if (typeof input.pattern === 'string') raw = input.pattern;
  }
  return redactText(swapKnownPrefixes(raw, worktree, home)).text.slice(0, COMMAND_MAX);
}

// exit_code: for Bash, an "Exit code N" head wins; no such line and not an error
// is 0; an error whose code cannot be read is null. For every other tool the
// "Exit code" words are not an exit signal (a Read result may simply start with
// them): not an error is 0, an error is null.
function exitCodeFor(content, isError, toolName = '') {
  if (toolName === 'Bash') {
    const m = EXIT_CODE_RE.exec(resultHead(content));
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (isNonNegInt(n)) return n;
    }
  }
  return isError ? null : 0;
}

// Read <configDir>/projects/*/<sessionId>.jsonl and pair assistant tool_use
// blocks with the user tool_result carrying their id. null when the session id
// is illegal or no transcript file exists. Rows keep transcript order.
// isolated (optional, default false): this dispatch ran under bwrap.
// worktree / home (optional, default ''): literal path prefixes swapped to
// "." / "~" in the command column before redaction; empty swaps nothing.
function collect(configDir, sessionId, isolated = false, worktree = '', home = '') {
  if (typeof sessionId !== 'string' || !SESSION_RE.test(sessionId)) return null;
  if (typeof configDir !== 'string' || !configDir) return null;
  let projects;
  try {
    projects = fs.readdirSync(path.join(configDir, 'projects'));
  } catch {
    return null;
  }
  projects.sort();
  const uses = []; // {id, name, input} in transcript order
  const results = new Map(); // tool_use_id -> {is_error, content}
  let found = false;
  for (const proj of projects) {
    if (proj === '.' || proj === '..') continue;
    const file = path.join(configDir, 'projects', proj, `${sessionId}.jsonl`);
    let txt;
    try {
      txt = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    found = true;
    for (const line of txt.split('\n')) {
      if (!line) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!o || typeof o !== 'object') continue;
      const msg = o.message;
      if (!msg || typeof msg !== 'object') continue;
      const content = msg.content;
      if (!Array.isArray(content)) continue;
      if (o.type === 'assistant') {
        for (const block of content) {
          if (!block || block.type !== 'tool_use') continue;
          if (typeof block.id !== 'string' || !block.id) continue;
          if (typeof block.name !== 'string' || !block.name) continue;
          uses.push({ id: block.id, name: block.name, input: block.input });
        }
      } else if (o.type === 'user') {
        for (const block of content) {
          if (!block || block.type !== 'tool_result') continue;
          if (typeof block.tool_use_id !== 'string' || !block.tool_use_id) continue;
          if (results.has(block.tool_use_id)) continue;
          results.set(block.tool_use_id, {
            isError: block.is_error === true,
            content: block.content,
          });
        }
      }
    }
  }
  if (!found) return null;
  const host = os.hostname();
  const iso = isolated === true;
  const rows = uses.map((u) => {
    // No matching tool_result: the engine was killed / timed out / the call has
    // not returned. exit_code and output_chars stay null — no result received,
    // not a success.
    const r = results.get(u.id);
    return {
      tool: u.name,
      command: commandFor(u.name, u.input, worktree, home),
      exit_code: r ? exitCodeFor(r.content, r.isError, u.name) : null,
      output_chars: r ? outputChars(r.content) : null,
      host,
      isolated: iso,
    };
  });
  return rows.length > MAX_ROWS ? rows.slice(-MAX_ROWS) : rows;
}

function runCli(argv) {
  let configDir = '';
  let session = '';
  let out = '';
  let isolated = 0;
  let worktree = '';
  let home = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config-dir') configDir = argv[++i] || '';
    else if (argv[i] === '--session') session = argv[++i] || '';
    else if (argv[i] === '--out') out = argv[++i] || '';
    else if (argv[i] === '--isolated') isolated = argv[++i] === '1' ? 1 : 0;
    else if (argv[i] === '--worktree') worktree = argv[++i] || '';
    else if (argv[i] === '--home') home = argv[++i] || '';
  }
  if (!out) return { error: 'no_out' };
  const rows = collect(configDir, session, isolated === 1, worktree, home);
  if (rows === null) return { error: 'no_transcript' };
  const body = rows.map((r) => JSON.stringify(r)).join('\n');
  // mode 只在新建時生效；檔案已存在時靠 fchmod 收緊，再寫內容。
  const fd = fs.openSync(out, 'w', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, body ? body + '\n' : '');
  } finally {
    fs.closeSync(fd);
  }
  return { path: out, count: rows.length };
}

function cli(argv) {
  let result;
  try {
    result = runCli(argv);
  } catch {
    result = { error: 'write_failed' };
  }
  try {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    // stdout is best effort; the caller only reads exit 0 + whatever landed.
  }
}

if (require.main === module) {
  cli(process.argv.slice(2));
  process.exit(0);
}

module.exports = {
  collect,
  KEYS,
  COMMAND_MAX,
  SESSION_RE,
  resultHead,
  outputChars,
  exitCodeFor,
  commandFor,
};
