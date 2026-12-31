#!/usr/bin/env node
'use strict';

/**
 * measure-session-usage.js — read-only, content-free session usage probe.
 *
 *   node scripts/measure-session-usage.js <session.jsonl | project-coded-dir>
 *
 * Prints ONLY segment, model, timestamp and token counts for the first assistant
 * call carrying `usage`. When the file has a `compact_boundary`, that call is
 * the first one after the LAST boundary (`segment: after_compact`). When the
 * file has none, it is the first such call in the whole file
 * (`segment: session_start`). Counts are
 * `usage.input_tokens + cache_read_input_tokens + cache_creation_input_tokens`
 * (the same message id seen again is counted once). The parser reads only
 * `type` / `subtype` / `timestamp` / `message.id` / `message.model` /
 * `message.usage` fields — message `content` (text) is never read or printed.
 * A directory argument picks the newest top-level `*.jsonl` by mtime.
 *
 * No flags exist: any argument starting with `-` is refused (exit 2), so the
 * guard's fixed shape `node scripts/measure-session-usage.js [path]` cannot
 * be widened into a content dump. `handoff_calls` has no source in a session
 * file, so it always prints `算不出` instead of inventing a number.
 * Exit 2 on usage error, missing input, or no usable assistant usage (after
 * the last boundary when one exists, otherwise anywhere in the file).
 */

const fs = require('node:fs');
const path = require('node:path');

function fail(msg) {
  process.stderr.write(`measure-session-usage: ${msg}\n`);
  process.exit(2);
}

function resolveFile(arg) {
  let st;
  try { st = fs.statSync(arg); } catch { fail(`no such path: ${arg}`); }
  if (st.isFile()) return arg;
  if (!st.isDirectory()) fail(`not a file or directory: ${arg}`);
  let entries;
  try { entries = fs.readdirSync(arg, { withFileTypes: true }); } catch (e) { fail(`cannot list ${arg}: ${e.code || e.message}`); }
  const candidates = entries
    .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
    .map((e) => { const p = path.join(arg, e.name); return { p, m: fs.statSync(p).mtimeMs }; })
    .sort((a, b) => (b.m - a.m) || (a.p < b.p ? -1 : 1));
  if (!candidates.length) fail(`no *.jsonl file in ${arg}`);
  return candidates[0].p;
}

function num(v) { return Number.isFinite(v) ? v : 0; }

// Extracts only the fields this tool may ever see. `content` is never touched.
function extract(rec) {
  if (!rec || typeof rec !== 'object') return null;
  if (rec.type === 'system' && rec.subtype === 'compact_boundary') return { kind: 'boundary' };
  if (rec.type !== 'assistant' || !rec.message || typeof rec.message !== 'object') return null;
  const u = rec.message.usage;
  if (!u || typeof u !== 'object') return null;
  return {
    kind: 'assistant',
    id: typeof rec.message.id === 'string' ? rec.message.id : null,
    model: typeof rec.message.model === 'string' ? rec.message.model : 'unknown',
    timestamp: typeof rec.timestamp === 'string' ? rec.timestamp : '',
    input: num(u.input_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheCreation: num(u.cache_creation_input_tokens),
  };
}

// Remembered so a null result can keep the historical "after a compact_boundary"
// error when a boundary exists, and use the no-usage error when the file has none.
let lastScanSawBoundary = false;

// Streams the file in fixed 1 MiB chunks, calling fn once per line as a
// Buffer (no trailing '\n'). Lines are split on the 0x0a byte before any
// decoding, so a multi-byte character split across chunks is never cut.
// The whole file is never held in memory; the final line is delivered even
// without a trailing newline. The file is closed when done.
const CHUNK_BYTES = 1024 * 1024;

function forEachLine(file, fn) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { fail(`cannot read ${file}: ${e.code || e.message}`); }
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  let pending = Buffer.alloc(0);
  let readErr = null;
  try {
    for (;;) {
      let n;
      try { n = fs.readSync(fd, buf, 0, CHUNK_BYTES, null); } catch (e) { readErr = e; break; }
      if (n === 0) break;
      const data = pending.length
        ? Buffer.concat([pending, Buffer.from(buf.subarray(0, n))])
        : Buffer.from(buf.subarray(0, n));
      let start = 0;
      let nl;
      while ((nl = data.indexOf(0x0a, start)) !== -1) {
        fn(data.subarray(start, nl));
        start = nl + 1;
      }
      pending = Buffer.from(data.subarray(start));
    }
    if (!readErr && pending.length) fn(pending);
  } finally {
    fs.closeSync(fd);
  }
  if (readErr) fail(`cannot read ${file}: ${readErr.code || readErr.message}`);
}

function firstAfterLastBoundary(file) {
  let boundarySeen = false;
  const seen = new Set();
  let first = null;
  forEachLine(file, (lineBuf) => {
    let line;
    try { line = lineBuf.toString('utf8'); } catch { return; }
    if (!line.trim()) return;
    let rec;
    try { rec = JSON.parse(line); } catch { return; }
    const e = extract(rec);
    if (!e) return;
    if (e.kind === 'boundary') { boundarySeen = true; seen.clear(); first = null; return; }
    if (first) return;
    if (e.id !== null) {
      if (seen.has(e.id)) return;
      seen.add(e.id);
    }
    first = e;
  });
  lastScanSawBoundary = boundarySeen;
  if (!first) return null;
  return { ...first, segment: boundarySeen ? 'after_compact' : 'session_start' };
}

function main(argv) {
  if (argv.length !== 1 || argv[0].startsWith('-')) fail('usage: node scripts/measure-session-usage.js <session.jsonl | project-coded-dir>');
  const file = resolveFile(argv[0]);
  const first = firstAfterLastBoundary(file);
  if (!first) {
    fail(lastScanSawBoundary
      ? `no assistant call with usage after a compact_boundary in ${file}`
      : `no assistant call with usage in ${file}`);
  }
  process.stdout.write(
    `segment: ${first.segment}\n` +
    `model: ${first.model}\n` +
    `timestamp: ${first.timestamp}\n` +
    `input_tokens: ${first.input}\n` +
    `cache_read_input_tokens: ${first.cacheRead}\n` +
    `cache_creation_input_tokens: ${first.cacheCreation}\n` +
    `total_input_tokens: ${first.input + first.cacheRead + first.cacheCreation}\n` +
    `handoff_calls: 算不出\n`);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { extract, firstAfterLastBoundary, resolveFile };
