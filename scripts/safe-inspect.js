#!/usr/bin/env node
'use strict';
// safe-inspect: keys/structure only; every scalar value is masked, even with an innocuous key.
// Usage: node scripts/safe-inspect.js docker <container> | env | file <path> | text <path>
// text mode: generic result files (dispatch result .md/.json/.log/.jsonl, lanes/rb dirs): every
// line is masked in full; JSON lines keep their keys and mask each string value. No structure
// guessing — the whole line is the mask unit, so nothing can slip through unmasked.
// No shell, dependencies, raw child output or input-bearing error messages. See docs/guide/safe-inspect.md.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

// Keys and structure stay visible, so personal data (ID, mobile, email, card) inside a key is masked too.
const { maskPii } = require('../hooks/_shared/secret-patterns.js');
const maskKey = (key) => maskPii(key).text;
function mask(value) {
  const text = String(value);
  return `***len=${text.length} sha8=${createHash('sha256').update(text).digest('hex').slice(0, 8)}`;
}
function maskObject(value, envList = false) {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (envList && typeof item === 'string') {
        const split = item.indexOf('=');
        if (split >= 0) return `${item.slice(0, split + 1)}${mask(item.slice(split + 1))}`;
      }
      return maskObject(item);
    });
  }
  if (value !== null && typeof value === 'object') {
    // fromEntries also preserves keys such as __proto__ as ordinary own properties.
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [maskKey(key), maskObject(item, key === 'Env')]));
  }
  return mask(value);
}
function literal(value) {
  const text = value.trim();
  if (text.startsWith('"')) {
    // JSON/C/.env double-quoted strings share the common escapes. A failed parse stays opaque.
    const m = /^("(?:\\.|[^"\\])*")/.exec(text);
    if (m) { try { return JSON.parse(m[1]); } catch { return m[1].slice(1, -1); } }
  }
  const single = /^'((?:\\.|[^'\\])*)'/.exec(text);
  if (single) return single[1].replace(/\\(['\\])/g, '$1');
  return text.replace(/\s+(?:#|\/\/).*$/, '');
}
const YAML_BLOCK = /^([|>](?:[+-]?\d?|\d[+-]?))(?:\s+#.*)?$/;
function maskFile(text) {
  try { return `${JSON.stringify(maskObject(JSON.parse(text)), null, 2)}\n`; }
  catch { /* Not JSON: parse known line shapes, mask every other non-empty line in full. */ }
  let yamlBlockIndent = null;
  let commentBlock = false;
  return text.split(/\r?\n/).map((line) => {
    if (!line.trim()) return '';
    const indent = /^\s*/.exec(line)[0];
    if (yamlBlockIndent !== null) {
      if (indent.length > yamlBlockIndent) return `${indent}${mask(line.trim())}`;
      yamlBlockIndent = null;
    }
    if (commentBlock) {
      if (line.includes('*/')) commentBlock = false;
      return `${indent}${mask(line.trim())}`;
    }
    const commentCode = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
    const commentStart = commentCode.indexOf('/*');
    if (commentStart >= 0 && !commentCode.slice(commentStart + 2).includes('*/')) commentBlock = true;
    if (/^\s*\/\*/.test(line)) return `${indent}${mask(line.trim())}`;
    if (/^\s*(?:<\?php|\?>)\s*$/.test(line)) return line.trim();
    let m = /^(\s*)define\(\s*(['"])([A-Za-z_]\w*)\2\s*,\s*(.*?)\s*\);(?:\s*\/\/.*)?\s*$/.exec(line);
    if (m) return `${m[1]}define(${m[2]}${m[3]}${m[2]}, ${JSON.stringify(mask(literal(m[4])))});`;
    m = /^(\s*)(\$[A-Za-z_]\w*)\s*=\s*(.*?);(?:\s*\/\/.*)?\s*$/.exec(line);
    if (m) return `${m[1]}${m[2]} = ${JSON.stringify(mask(literal(m[3])))};`;
    m = /^(\s*#\s*define\s+)([A-Za-z_]\w*)(?:\s+(.*))?$/.exec(line);
    if (m) return `${m[1]}${m[2]}${m[3] === undefined ? '' : ` "${mask(literal(m[3]))}"`}`;
    m = /^(\s*(?:export\s+)?)([A-Za-z_][\w.-]*)(\s*=\s*)(.*)$/.exec(line);
    if (m) return `${m[1]}${m[2]}${m[3]}${mask(literal(m[4]))}`;
    m = /^(\s*(?:-\s+)?)([A-Za-z_][\w.-]*|"[^"\\]*"|'[^'\\]*')(\s*:\s*)(.*)$/.exec(line);
    if (m) {
      // YAML nested mappings and block indicators are structure; block body lines are masked below.
      const value = m[4].trim();
      const block = YAML_BLOCK.exec(value);
      if (block) yamlBlockIndent = indent.length;
      return `${m[1]}${maskKey(m[2])}${m[3]}${value === '' ? '' : block ? block[1] : mask(literal(value))}`;
    }
    m = /^(\s*-\s+)(.*)$/.exec(line);
    if (m) {
      const block = YAML_BLOCK.exec(m[2].trim());
      if (block) yamlBlockIndent = indent.length;
      return `${m[1]}${block ? block[1] : mask(literal(m[2]))}`;
    }
    // Comments, unknown syntax and multiline continuations may also contain secrets. Never echo them.
    return `${/^\s*/.exec(line)[0]}${mask(line.trim())}`;
  }).join('\n');
}
// text mode: whole-line masking for generic result files. JSON lines keep keys, mask every
// string value (structure stays visible); every other line is masked in full. The mask unit is
// the line, so a value split across lines or hidden in a comment cannot slip through.
function maskTextLine(line) {
  // Only a truly empty line is structure; a whitespace-only line is nonempty and masked in full.
  if (line === '') return line;
  let parsed;
  try { parsed = JSON.parse(line); } catch { return mask(line); }
  if (parsed === null || typeof parsed !== 'object') return mask(line);
  return JSON.stringify(maskObject(parsed));
}
function maskText(text) {
  return text.split('\n').map(maskTextLine).join('\n');
}
function main(args) {
  try {
    if (args.length === 1 && args[0] === 'env') {
      process.stdout.write(`${JSON.stringify(maskObject(process.env), null, 2)}\n`);
    } else if (args.length === 2 && args[0] === 'file') {
      process.stdout.write(maskFile(fs.readFileSync(args[1], 'utf8')));
    } else if (args.length === 2 && args[0] === 'text') {
      process.stdout.write(maskText(fs.readFileSync(args[1], 'utf8')));
    } else if (args.length === 2 && args[0] === 'docker') {
      const r = spawnSync('docker', ['inspect', '--', args[1]], {
        encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (r.error || r.status !== 0) throw new Error('inspect failed');
      const value = JSON.parse(r.stdout);
      process.stdout.write(`${JSON.stringify(maskObject(value), null, 2)}\n`);
    } else {
      process.stderr.write('Usage: node scripts/safe-inspect.js docker <container> | env | file <path> | text <path>\n');
      return 2;
    }
    return 0;
  } catch {
    // OS, child and parse errors can quote the input (including a credential). Keep diagnostics fixed.
    process.stderr.write('safe-inspect: unable to inspect input safely\n');
    return 1;
  }
}
if (require.main === module) process.exitCode = main(process.argv.slice(2));
