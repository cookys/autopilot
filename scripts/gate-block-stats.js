#!/usr/bin/env node
'use strict';
// gate-block-stats.js — how often each hook gate blocked, and how often it was retried away.
// Deterministic string comparison over Claude Code session transcripts (*.jsonl). No model calls, no network.
// Input: the FIRST LEVEL of --dir only (required, no default; nothing under the home dir is ever touched).
//
// A block is a tool_result with is_error true whose text contains "hook error" (a failed command is not a
// block); its gate comes from the first shape that matches:
//   1. PreToolUse:<Tool> hook error: <gate>: ...            -> the leading name right after "hook error: "
//   2. hook error: [sh <...>/fleet-hook-run.sh <gate>] ...  -> the last bracketed path segment
//   4. hook error: [node <...>/hooks/<gate>.js] ...         -> the hook file's basename (not post-tool-chain)
//   5. a fixed message-prefix table (PREFIX_GATES) for gates whose text names no gate
//   6. hook error: [node <...>/post-tool-chain.js ...]     -> "post-tool-chain" (the chain hides which gate)
//   3. hook error: <free text> (<gate>) ...                 -> the last (... [a-z0-9-]+ ...) on the first line
// (listed in evaluation order; the numbers are the RE_SHAPE names in the code)
// A block with no extractable name is counted under "unknown".
// retried_ok: within the SAME transcript file, a later tool_use of the same tool name inside the next
// 3 tool_uses after the blocked call whose tool_result is is_error-not-true counts as one retried_ok
// for that block (max 1 per block).
//
// Leak-proof by construction: every emitted gate label passes ^[a-z0-9-]{1,48}$ (the 48-char bound also
// stops a long free-text run of a-z0-9- from being laundered as a name), anything else becomes "unknown",
// and no message text, file path, hostname or tool input ever reaches stdout or stderr — stderr carries
// only the count of unparseable lines.
//
// Usage: node scripts/gate-block-stats.js --dir <dir> [--json]
//   --json   print [{"gate":..,"blocked":N,"retried_ok":N}] instead of the text table
// Exit: 0 ok; 2 usage error (--dir missing/unknown flag/empty dir value);
//       3 --dir is not a directory.
// Tests: scripts/gate-block-stats.test.js
const fs = require('fs');
const path = require('path');

const RETRY_WINDOW = 3;
const GATE_RE = /^[a-z0-9-]{1,48}$/;
const UNKNOWN = 'unknown';

// Shape 1: "PreToolUse:Bash hook error: foreman-guard: ..." — the token right after "hook error: " up to the colon.
// A rule suffix ("bash-launch-guard (bare-ls): ...") is skipped: the gate is the leading token.
const RE_SHAPE1 = /hook error:\s*([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:\s*\([a-z0-9-]+\))?\s*:/;
// Shape 2: "hook error: [sh /x/hooks/fleet-hook-run.sh bash-test-timeout-guard]: BLOCKED" — last bracketed
// path segment of fleet-hook-run.sh.
const RE_SHAPE2 = /hook error:\s*\[sh [^\]\n]*\/fleet-hook-run\.sh ([^\]\n]+)\]/;
// Shape 4: "hook error: [node /x/hooks/close-dangling.js]: ..." — the hook file's basename.
const RE_SHAPE4 = /hook error:\s*\[(?:node|sh|bash) [^\]\n]*\/hooks\/([a-z0-9-]+)\.(?:js|sh)\]/;
// Shape 3: "hook error: <free text> (<gate>)" — the LAST hyphenated paren token on the first line wins.
// Gate names are hyphenated; a bare "(s)" or "(2)" in the prose is not one.
const RE_SHAPE3_PAREN = /\(([a-z][a-z0-9]*-[a-z0-9-]+)\)/g;
// Shape 5: gates whose message names no gate. A fixed prefix -> gate table, each prefix copied from the
// emitting hook's source (grep the prefix to find it); checked anywhere in the first line.
const PREFIX_GATES = [
  ['這個指令會印出秘密', 'secret-print'],                              // scripts/lib/bash-launch-rules.js
  ['會讀到真正的 Claude 預設設定目錄', 'claude-home-read-guard'],        // hooks/claude-home-read-guard.js
  ['這則 send 是在派工', 'fleet-send-work-order-guard'],                // hooks/fleet-send-work-order-guard.js
  ['fleet 終態呼叫', 'pm-terminal-call-guard'],                         // hooks/pm-terminal-call-guard.js
];
// Shape 6: "hook error: [node /x/hooks/post-tool-chain.js --pre <gates...>]: ..." — the chain runs many gates
// and the message does not say which one blocked; counted as "post-tool-chain" (not "unknown") when shape 5
// finds no prefix.
const RE_SHAPE6_CHAIN = /hook error:\s*\[node [^\]\n]*\/hooks\/post-tool-chain\.js[ \]]/;

// Non-blocking hook errors (any exit other than 2) still write "hook error" into the
// transcript, but the tool call ran. Counting them inflates blocked totals.
function isNonBlockingHookError(text) {
  return typeof text === 'string' && /non-blocking status code/i.test(text);
}

// Path-shaped labels such as scripts/dispatch-foreman.sh are command names, not gates.
function isScriptPathLabel(name) {
  if (typeof name !== 'string' || !name) return false;
  return /(?:^|\/)scripts\/[^/\s]+\.sh$/.test(name) || /^scripts:[^:]+\.sh$/.test(name);
}

function looksLikeScriptPathHook(text) {
  if (typeof text !== 'string' || !text) return false;
  const firstLine = text.split('\n', 1)[0];
  const m = /hook error:\s*\[([^\]]*)\]/.exec(firstLine);
  if (!m) return false;
  // Same one-level shape as isScriptPathLabel: scripts/<name>.sh, not any descendant .sh under scripts/.
  return m[1].split(/\s+/).some((tok) => isScriptPathLabel(tok));
}

// Extract a gate name from a blocked tool_result text, or null when no shape matches.
function extractGate(text) {
  if (typeof text !== 'string' || !text) return null;
  if (isNonBlockingHookError(text) || looksLikeScriptPathHook(text)) return null;
  const firstLine = text.split('\n', 1)[0];
  let name = null;
  const m1 = RE_SHAPE1.exec(text);
  if (m1) name = m1[1];
  if (name === null) {
    const m2 = RE_SHAPE2.exec(text);
    if (m2) name = m2[1];
  }
  if (name === null) {
    const m4 = RE_SHAPE4.exec(text);
    // The chain hides which gate blocked: leave it to the prefix table (shape 5) and the chain label (shape 6).
    if (m4 && m4[1] !== 'post-tool-chain') name = m4[1];
  }
  if (name === null) {
    const hit = PREFIX_GATES.find(([prefix]) => firstLine.includes(prefix));
    if (hit) name = hit[1];
  }
  if (name === null && RE_SHAPE6_CHAIN.test(firstLine)) name = 'post-tool-chain';
  if (name === null) {
    // Shape 3 scans the first line only; later lines may carry unrelated paren tokens.
    const parens = [...firstLine.matchAll(RE_SHAPE3_PAREN)].map((m) => m[1]);
    if (parens.length) name = parens[parens.length - 1];
  }
  // Free text can satisfy the character class (a long a-z0-9- run, an uppercase-only blob is caught by
  // the class itself); the length bound plus this final check keep non-names out of the output.
  if (isScriptPathLabel(name)) return null;
  return typeof name === 'string' && GATE_RE.test(name) ? name : null;
}

// tool_result content may be a plain string or an array of {type:"text",text} blocks.
function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text);
    if (parts.length) return parts.join('\n');
  }
  return '';
}

function safeToolName(name) {
  return typeof name === 'string' && name ? name : null;
}

// One transcript file -> { stats: Map gate -> {blocked, retried_ok}, badLines: number }.
// Sequential pass: assistant tool_use calls are collected in file order (id -> index). When a
// blocking tool_result arrives for call i, the look-ahead runs over the tool_uses that FOLLOW call i
// in the same file (calls i+1 .. i+window): a later tool_use whose name equals the blocked call's name
// and whose tool_result is is_error-not-true counts as ONE retried_ok for that block (max 1 per
// block). A call with no result line yet can never be a successful retry.
// Yield lines in chunks: seat transcripts exceed V8's max string length (~512 MiB), so a
// whole-file readFileSync would throw and silently drop the busiest transcripts.
function* readLines(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let rest = Buffer.alloc(0);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      let chunk = Buffer.concat([rest, buf.subarray(0, n)]);
      let start = 0;
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
        yield chunk.toString('utf8', start, i);
        start = i + 1;
      }
      rest = chunk.subarray(start);
    }
    if (rest.length) yield rest.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function analyzeTranscript(lines, window = RETRY_WINDOW) {
  const stats = new Map();
  let badLines = 0;
  const names = []; // calls[i].name, in file order
  const results = new Map(); // tool_use index -> boolean isError
  const idToIndex = new Map(); // tool_use id -> index in names
  const bump = (gate, key) => {
    let s = stats.get(gate);
    if (!s) { s = { blocked: 0, retried_ok: 0 }; stats.set(gate, s); }
    s[key] += 1;
  };
  // Gate of a blocked call, remembered so the retried_ok lands on the right row.
  const gateOf = new Map(); // tool_use index -> gate name

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { badLines += 1; continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { badLines += 1; continue; }
    const content = obj.message && typeof obj.message === 'object' ? obj.message.content : null;
    if (!Array.isArray(content)) continue;

    if (obj.type === 'assistant') {
      for (const block of content) {
        if (!block || typeof block !== 'object' || block.type !== 'tool_use') continue;
        const toolName = safeToolName(block.name);
        if (toolName === null) continue;
        const idx = names.length;
        names.push(toolName);
        if (typeof block.id === 'string' && block.id) idToIndex.set(block.id, idx);
      }
      continue;
    }
    if (obj.type !== 'user') continue;

    for (const block of content) {
      if (!block || typeof block !== 'object' || block.type !== 'tool_result') continue;
      const idx = typeof block.tool_use_id === 'string' ? idToIndex.get(block.tool_use_id) : undefined;
      if (idx === undefined) continue;
      const isError = block.is_error === true;
      results.set(idx, isError);
      if (!isError) continue;
      // Only a hook's refusal is a gate block; an ordinary failed command ("Exit code 1") is not.
      const text = resultText(block.content);
      if (!text.includes('hook error')) continue;
      if (isNonBlockingHookError(text) || looksLikeScriptPathHook(text)) continue;
      const gate = extractGate(text) || UNKNOWN;
      gateOf.set(idx, gate);
      bump(gate, 'blocked');
    }
  }

  if (window > 0) {
    for (const [idx, gate] of gateOf) {
      const blockedName = names[idx];
      for (let j = idx + 1; j <= Math.min(idx + window, names.length - 1); j++) {
        if (names[j] !== blockedName) continue;
        if (results.get(j) === false) {
          bump(gate, 'retried_ok'); // max 1 per block: break after the first success
          break;
        }
      }
    }
  }
  return { stats, badLines };
}

function mergeStats(total, part) {
  for (const [gate, s] of part) {
    let t = total.get(gate);
    if (!t) { t = { blocked: 0, retried_ok: 0 }; total.set(gate, t); }
    t.blocked += s.blocked;
    t.retried_ok += s.retried_ok;
  }
  return total;
}

function sortedRows(stats) {
  // blocked desc, then retried_ok desc, then gate asc so the table is deterministic
  return [...stats.entries()]
    .map(([gate, s]) => ({ gate, blocked: s.blocked, retried_ok: s.retried_ok }))
    .sort((a, b) => b.blocked - a.blocked || b.retried_ok - a.retried_ok || (a.gate < b.gate ? -1 : a.gate > b.gate ? 1 : 0));
}

function renderTable(rows) {
  const lines = ['gate\tblocked\tretried_ok'];
  for (const r of rows) lines.push(`${r.gate}\t${r.blocked}\t${r.retried_ok}`);
  return lines.join('\n') + '\n';
}

function parseArgs(argv) {
  const a = { dir: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--dir') {
      const value = argv[++i];
      if (value == null || value === '' || value.startsWith('--')) {
        process.stderr.write('gate-block-stats: --dir needs a value\n');
        process.exit(2);
      }
      a.dir = value;
    } else if (k === '--json') {
      a.json = true;
    } else {
      process.stderr.write('usage: gate-block-stats.js --dir <dir> [--json]\n');
      process.exit(2);
    }
  }
  if (!a.dir) {
    process.stderr.write('gate-block-stats: --dir is required\n');
    process.exit(2);
  }
  return a;
}

function main(argv) {
  const a = parseArgs(argv);
  let entries;
  try {
    entries = fs.readdirSync(a.dir, { withFileTypes: true });
  } catch (e) {
    // Any readdir failure (ENOENT, ENOTDIR, EACCES, EPERM...) exits 3 with a fixed message: an uncaught
    // error would print the --dir path to stderr.
    process.stderr.write(`gate-block-stats: --dir is not a readable directory (${String(e.code || 'error').replace(/[^A-Z]/g, '')})\n`);
    process.exit(3);
  }
  const files = entries
    .filter((d) => d.isFile() && /\.jsonl$/.test(d.name))
    .map((d) => d.name)
    .sort();
  const total = new Map();
  let badLines = 0;
  let unreadable = 0;
  for (const name of files) {
    let part;
    try { part = analyzeTranscript(readLines(path.join(a.dir, name))); } catch { unreadable += 1; continue; }
    mergeStats(total, part.stats);
    badLines += part.badLines;
  }
  if (unreadable > 0) process.stderr.write(`gate-block-stats: skipped ${unreadable} unreadable file(s)\n`);
  if (badLines > 0) {
    // count only — the unparseable lines may carry arbitrary transcript content
    process.stderr.write(`gate-block-stats: skipped ${badLines} unparseable line(s)\n`);
  }
  const rows = sortedRows(total);
  if (a.json) process.stdout.write(JSON.stringify(rows) + '\n');
  else process.stdout.write(renderTable(rows));
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { extractGate, analyzeTranscript, readLines, main, isNonBlockingHookError };