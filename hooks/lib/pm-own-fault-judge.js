'use strict';
const phrases = require('./own-fault-phrases.js');

function plainText(text) {
  return String(text).replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$/gm, '')
    .replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*$/gm, '')
    .replace(/`+[^`\n]*`+/g, '').replace(/^\s*>.*$/gm, '')
    .replace(/「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"\n]*"|'[^'\n]*'/g, '');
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
  let dispatch = false, commit = false, rulesWrite = false, planWrite = false;
  for (const tool of tools) {
    const name = String(tool.name || ''); const input = tool.input || {};
    if (/^mcp__fleet__dispatch(?:$|__)/i.test(name) || /^mcp__fleet__task[_-]?create$/i.test(name)) dispatch = true;
    const target = String(input.file_path || input.path || '');
    if (/^(Write|Edit|MultiEdit)$/i.test(name)) {
      if (/(?:^|\/)(?:CLAUDE\.md|knowledge(?:\/|$)|rules(?:\/|$)|\.rules(?:\/|$))/.test(target)) rulesWrite = true;
      if (/(?:^|[\s\/])knowledge\/plans\//.test(target)) planWrite = true;
    }
    if (/^(Bash|bash)$/i.test(name)) {
      const command = String(input.command || '');
      if (/\bgit\s+(?:-C\s+\S+\s+)?commit\b/.test(command)) commit = true;
      if (/(?:\b(?:cat|echo|printf|tee|sed|perl|python\w*|touch|mkdir|cp|mv)\b|>|\bapply_patch\b)[\s\S]*(?:CLAUDE\.md|(?:^|[\s\/])knowledge\/|(?:^|[\s\/])rules(?:\/|\b)|(?:^|[\s\/])\.rules(?:\/|\b))/m.test(command)) rulesWrite = true;
    }
  }
  return { phrase: match ? match[0] : null, has_mechanism: dispatch || planWrite || (commit && rulesWrite) };
}
function parse(text) { return String(text).split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean); }
module.exports = { judge, splitTurns, parse, plainText };
