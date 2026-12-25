#!/usr/bin/env node
/**
 * large-file-warner — PreToolUse/Read
 * Warns at 500KB, hard blocks at 2MB. Bypasses if offset/limit specified.
 */

'use strict';
const hookLog = require('./_shared/hook-log.js');
hookLog.armStats('large-file-warner', module);

const fs = require('fs');
const { isEnabled } = require('./_shared/opt-in');

if (!isEnabled('large-file-warner')) process.exit(0);

const { gateHint } = require('./lib/gate-hint.js');

const WARN_BYTES = 500 * 1024;
const BLOCK_BYTES = 2 * 1024 * 1024;

// Content-free stat columns for the guard-stats row (01MAMBYYHVJHKS97K6BDK39DBR): the file's
// byte size and an extension tag — lowercase, only [a-z0-9]{1,8} is kept verbatim, anything
// else is 'other', no extension is 'none'. Never a path, filename or content.
function extTag(p) {
  const base = String(p).split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return 'none'; // no extension; a leading dot is the filename's, not one
  const ext = base.slice(dot + 1).toLowerCase();
  if (!ext) return 'none';
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : 'other';
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + 'MB';
  return (bytes / 1024).toFixed(0) + 'KB';
}

try {
  // Read fd 0 directly — opening the '/dev/stdin' PATH throws ENXIO in the
  // Bun-spawned hook environment (verified 2.1.186), but fd 0 carries the payload.
  // Same fallback chain as failure-escalation.js. #6305.
  let raw;
  try { raw = fs.readFileSync(0, 'utf8'); }
  catch { raw = fs.readFileSync('/dev/stdin', 'utf8'); }
  const input = JSON.parse(raw);
  const toolInput = input.tool_input || {};
  const filePath = toolInput.file_path;

  if (!filePath) process.exit(0);

  // If offset/limit specified, caller knows what they're doing
  if (toolInput.offset != null || toolInput.limit != null) process.exit(0);

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    // File doesn't exist or inaccessible — let the tool handle it
    process.exit(0);
  }

  const size = stat.size;

  if (size >= BLOCK_BYTES) {
    hookLog.setStatFields({ size, ext: extTag(filePath) });
    process.stderr.write(
      `BLOCKED: ${filePath} is ${formatSize(size)} (limit: ${formatSize(BLOCK_BYTES)}). ` +
      `Use offset/limit to read specific sections.\n` +
      gateHint('用 Read 的 offset/limit 參數分段讀取需要的部分', 'hooks/README.md') + '\n'
    );
    process.exit(2);
  }

  if (size >= WARN_BYTES) {
    hookLog.setStatFields({ size, ext: extTag(filePath) });
    const text =
      `WARNING: ${filePath} is ${formatSize(size)}. Consider using offset/limit for large files.\n`;
    process.stderr.write(text);
    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: text.replace(/\n$/, ''),
      },
    })}\n`);
    process.exit(0);
  }

  process.exit(0);
} catch (e) {
  // Safe passthrough — hook failure should never block the tool
  process.stderr.write(`large-file-warner error: ${e.message}\n`);
  process.exit(0);
}
