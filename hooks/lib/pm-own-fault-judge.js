'use strict';
const phrases = require('./own-fault-phrases.js');
const fs = require('fs');

function readTail(path, maxBytes = 8 * 1024 * 1024) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('maxBytes must be a positive integer');
  const fd = fs.openSync(path, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    let bytes = 0;
    while (bytes < buffer.length) {
      const n = fs.readSync(fd, buffer, bytes, buffer.length - bytes, start + bytes);
      if (!n) break;
      bytes += n;
    }
    const tail = buffer.subarray(0, bytes).toString('utf8');
    if (!start) return tail;
    const newline = tail.indexOf('\n');
    return newline < 0 ? '' : tail.slice(newline + 1);
  } finally { fs.closeSync(fd); }
}

function plainText(text) {
  return String(text).replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$/gm, '')
    .replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*$/gm, '')
    .replace(/`+[^`\n]*`+/g, '').replace(/^\s*>.*$/gm, '')
    .replace(/「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)/g, '');
}
function role(row) { return row && (row.type || (row.message && row.message.role)); }
function content(row) { return row && row.message ? row.message.content : null; }
function blocks(row) { const c = content(row); return Array.isArray(c) ? c : typeof c === 'string' ? [{ type: 'text', text: c }] : []; }
function isUser(row) { return role(row) === 'user' && !blocks(row).some(b => b && b.type === 'tool_result'); }
function splitTurns(rows) {
  const turns = []; let current = null;
  for (const row of rows) {
    if (isUser(row)) { current = []; turns.push(current); }
    else if (current && role(row) === 'assistant') current.push(row);
  }
  return turns;
}
function judge(turn) {
  const assistants = turn.filter(r => role(r) === 'assistant');
  const last = assistants[assistants.length - 1];
  const id = last && last.message && last.message.id;
  const lastParts = id ? assistants.filter(r => r.message && r.message.id === id) : [last];
  const text = plainText(lastParts.flatMap(blocks).filter(b => b && b.type === 'text').map(b => b.text || '').join('\n'));
  let match = null;
  for (const re of phrases) { const m = re.exec(text); if (m && (!match || m.index < match.index)) match = m; }
  const tools = assistants.flatMap(blocks).filter(b => b && b.type === 'tool_use');
  let dispatch = false, commit = false, write = false, rulesWrite = false, planWrite = false;
  for (const tool of tools) {
    const name = String(tool.name || ''); const input = tool.input || {};
    if (/^mcp__fleet__dispatch(?:$|__)/i.test(name) || /^mcp__fleet__task[_-]?create$/i.test(name)) dispatch = true;
    const target = String(input.file_path || input.path || '');
    if (/^(Write|Edit|MultiEdit)$/i.test(name)) {
      write = true;
      if (/(?:^|\/)(?:CLAUDE\.md|knowledge(?:\/|$)|rules(?:\/|$)|\.rules(?:\/|$))/.test(target)) rulesWrite = true;
      if (/(?:^|[\s\/])knowledge\/plans\//.test(target)) planWrite = true;
    }
    if (/^(Bash|bash)$/i.test(name)) {
      const command = String(input.command || '');
      if (/(?:\b(?:tee|sed\s+-i|touch|mkdir|cp|mv|apply_patch)\b|(?:^|[^>])>{1,2}(?!>))/.test(command)) write = true;
      if (/\bgit\s+(?:-C\s+\S+\s+)?commit\b/.test(command)) commit = true;
      if (/(?:\b(?:tee|sed|perl|python\w*|touch|mkdir|cp|mv)\b|>|\bapply_patch\b)[\s\S]*(?:CLAUDE\.md|(?:^|[\s\/])knowledge\/|(?:^|[\s\/])rules(?:\/|\b)|(?:^|[\s\/])\.rules(?:\/|\b))/m.test(command)) rulesWrite = true;
    }
  }
  return {
    phrase: match ? match[0] : null,
    has_mechanism: dispatch || planWrite || (commit && rulesWrite),
    excerpt: match ? text.slice(Math.max(0, match.index - 80), match.index + match[0].length + 80) : null,
    tool_calls: { dispatch, write, commit },
  };
}
function parse(text) { return String(text).split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean); }
module.exports = { judge, splitTurns, parse, plainText, readTail };
