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

const fs = require('fs');
const path = require('path');
const { gateHint } = require('./lib/gate-hint.js');

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const WRAPPERS = new Set(['env', 'sudo', 'nohup', 'time', 'timeout', 'command', 'exec', 'nice', 'stdbuf', 'npx', 'bunx', 'uvx']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

/** Split shell operators outside quotes; quoted text stays inside its segment. */
function splitSegments(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '\\' && quote !== "'" && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if ('\n\r;|&`(){}'.includes(ch)) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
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

/** Barred-family CLI names found in the command, looking inside `bash -c '...'` too. */
function cnClis(command, depth = 0) {
  const { familyOf, BARRED_FAMILIES } = require('../scripts/lib/cn-model-dispatch-gate.js');
  const found = [];
  for (const seg of splitSegments(command)) {
    const ws = words(seg);
    const p = programOf(ws);
    if (!p) continue;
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

  const hit = check(command, input.cwd);
  if (!hit) process.exit(0);
  process.stderr.write(
    `BLOCKED: 這個指令會把主機事實（${hit.classes.join('、')}）送給雲端中國供應商 CLI「${hit.program}」（${hit.family}）。`
    + '審查送件請改用 grok 或 claude-native；要用中國模型，只送去識別的乾淨稿，走 dispatch 腳本（01M8JPXD5Y）'
    + gateHint('把稿裡的內網位址、金鑰路徑、主機序號拿掉，或換成 grok／claude-native', 'hooks/README.md') + '\n'
  );
  process.exit(2);
}

if (require.main === module) main();

module.exports = { splitSegments, words, programOf, cnClis, outboundText, leakClasses, check };
