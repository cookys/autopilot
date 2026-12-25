#!/usr/bin/env node
'use strict';
/**
 * seat-cap-observe — counts from the seat-cap observe-only log (Fleet-Task 01M9V94HT5PSXH5PH9X1P428SF).
 *
 * hooks/_shared/seat-cap.js runs the foundation-seat guard depth0-delegate-gate
 * inside the post-tool-chain in observe-only mode (rows of the removed decision-recall-guard may still be in the file): each would-block or
 * would-warn appends one row {at, seat, hook, rule, would, sub} to
 * ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/seat-cap-observe.jsonl — no command text,
 * no paths, no reason text, no hashes. This script reads that file and prints, per
 * seat × hook × rule × would, how many rows it holds. It prints counts only.
 *
 * Usage:
 *   node scripts/seat-cap-observe.js [--since <ISO>] [--file <path>] [--missing-ok]
 *     --since <ISO>  only rows whose `at` is at or after this instant (unparsable: exit 64)
 *     --file <path>  read this file instead of the default (same default as seat-cap.js)
 *     --missing-ok   exit 0 silently when the file does not exist yet
 * Output: one tab-separated line `count  seat  hook  rule  would` per group, sorted, plus a
 * `total <n>` line. Exit codes: 0 ok, 64 usage, 66 file missing without --missing-ok.
 */

const fs = require('fs');
const path = require('path');
const { observeFile } = require('../hooks/_shared/seat-cap.js');

function usage() {
  process.stderr.write('usage: seat-cap-observe.js [--since <ISO>] [--file <path>] [--missing-ok]\n');
  process.exit(64);
}

function cli(argv) {
  let since = null;
  let file = null;
  let missingOk = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--since') {
      since = argv[++i];
      if (!since) usage();
      const t = Date.parse(since);
      if (!Number.isFinite(t)) {
        process.stderr.write(`seat-cap-observe: --since is not a parsable instant: ${since}\n`);
        process.exit(64);
      }
      since = t;
    } else if (a === '--file') {
      file = argv[++i];
      if (!file) usage();
    } else if (a === '--missing-ok') missingOk = true;
    else usage();
  }
  const target = file || observeFile(process.env);
  let text = '';
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch (e) {
    if (missingOk && e && e.code === 'ENOENT') return;
    process.stderr.write(`seat-cap-observe: cannot read ${target}: ${e && e.message}\n`);
    process.exit(66);
  }
  const counts = new Map();
  let total = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; } // a torn last line is not a row
    if (!row || typeof row !== 'object') continue;
    if (since !== null) {
      const at = Date.parse(row.at);
      if (!Number.isFinite(at) || at < since) continue;
    }
    const key = [row.seat || '', row.hook || '', row.rule || '', row.would || ''].join('\t');
    counts.set(key, (counts.get(key) || 0) + 1);
    total++;
  }
  const keys = [...counts.keys()].sort();
  for (const key of keys) process.stdout.write(`${counts.get(key)}\t${key.split('\t').join('\t')}\n`);
  process.stdout.write(`total\t${total}\n`);
}

if (require.main === module) cli(process.argv.slice(2));

module.exports = { cli };
