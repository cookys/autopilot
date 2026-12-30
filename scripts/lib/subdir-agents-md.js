#!/usr/bin/env node
'use strict';
// subdir-agents-md.js — prepend "Read <subdir>/AGENTS.md first" to a dispatch
// brief whose scope touches a subdirectory that ships an AGENTS.md (BL-0387).
// Codex, agy and OpenCode do not descend into subdirectories, so a worker
// started at the repo root never sees those rules unless the brief says so.
// A subdirectory counts only when <repo-root>/<dir>/AGENTS.md is a regular
// file, and only when the brief mentions the directory as a path (`dir/`);
// a brief already carrying the line for a directory is left alone for it.
// Detection is intentionally path-mention based: rails declare scope in the
// brief text, there is no separate scope field on dispatch-author.sh.
//
// CLI: --repo-root <dir> --prompt-file <file> --out <file>
//   Writes the (possibly prepended) brief to --out (never modifies the input)
//   and prints one JSON line {"changed":bool,"subdirs":[...]}.
//   Exits 0 on success, 2 on bad args / unreadable input.
// Library: computePrepend(briefText, repoRoot) -> {lines, subdirs}
//   subdirs sorted by name; lines are "Read <dir>/AGENTS.md first".
const fs = require('node:fs');
const path = require('node:path');

function computePrepend(briefText, repoRoot) {
  const subdirs = [];
  for (const entry of fs.readdirSync(repoRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const agents = path.join(repoRoot, entry.name, 'AGENTS.md');
    let isFile = false;
    try { isFile = fs.statSync(agents).isFile(); } catch { /* no AGENTS.md */ }
    if (!isFile) continue;
    // Path mention: `dir/` not preceded by a word char or `/` (so `x/scripts/`
    // or `scripts2/` do not count; `scripts/` at a boundary does).
    if (!new RegExp(`(^|[^\\w/])${entry.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`).test(briefText)) continue;
    if (new RegExp(`read\\s+${entry.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/AGENTS\\.md\\s+first`, 'i').test(briefText)) continue;
    subdirs.push(entry.name);
  }
  subdirs.sort();
  return { lines: subdirs.map((d) => `Read ${d}/AGENTS.md first`), subdirs };
}

function main(argv) {
  let repoRoot, promptFile, out;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo-root') repoRoot = argv[++i];
    else if (argv[i] === '--prompt-file') promptFile = argv[++i];
    else if (argv[i] === '--out') out = argv[++i];
    else { process.stderr.write(`subdir-agents-md: unknown argument ${argv[i]}\n`); process.exit(2); }
  }
  if (!repoRoot || !promptFile || !out) {
    process.stderr.write('usage: subdir-agents-md.js --repo-root <dir> --prompt-file <file> --out <file>\n');
    process.exit(2);
  }
  let text;
  try { text = fs.readFileSync(promptFile, 'utf8'); } catch (e) {
    process.stderr.write(`subdir-agents-md: cannot read ${promptFile}: ${e.message}\n`);
    process.exit(2);
  }
  const { lines, subdirs } = computePrepend(text, repoRoot);
  fs.writeFileSync(out, lines.length ? `${lines.join('\n')}\n\n${text}` : text);
  process.stdout.write(`${JSON.stringify({ changed: lines.length > 0, subdirs })}\n`);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { computePrepend };
