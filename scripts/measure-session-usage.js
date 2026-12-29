#!/usr/bin/env node
'use strict';

/**
 * measure-session-usage.js — read-only, content-free session usage probe.
 *
 *   node scripts/measure-session-usage.js <session.jsonl | project-coded-dir>
 *
 * Prints ONLY model, timestamp and token counts for the first assistant call
 * carrying `usage` after the LAST `compact_boundary` in the session file:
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
 * Exit 2 on usage error, missing input, or no usable boundary/usage.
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

function firstAfterLastBoundary(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { fail(`cannot read ${file}: ${e.code || e.message}`); }
  let boundarySeen = false;
  const seen = new Set();
  let first = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const e = extract(rec);
    if (!e) continue;
    if (e.kind === 'boundary') { boundarySeen = true; seen.clear(); first = null; continue; }
    if (!boundarySeen || first) continue;
    if (e.id !== null) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
    }
    first = e;
  }
  return first;
}

function main(argv) {
  if (argv.length !== 1 || argv[0].startsWith('-')) fail('usage: node scripts/measure-session-usage.js <session.jsonl | project-coded-dir>');
  const file = resolveFile(argv[0]);
  const first = firstAfterLastBoundary(file);
  if (!first) fail(`no assistant call with usage after a compact_boundary in ${file}`);
  process.stdout.write(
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
