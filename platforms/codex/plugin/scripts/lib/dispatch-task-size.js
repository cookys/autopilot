#!/usr/bin/env node
'use strict';

// dispatch-task-size.js — the task-ticket size fallback for the dispatchers
// (task 01MASSMV6GZ231ZP3GB69SF3RZ).
//
//   node scripts/lib/dispatch-task-size.js <fleet-task-id> [--bin <fleet>]
//
// Prints XS|S|M|L|XL when `fleet task show <id> --json` carries a size on the task
// (the real CLI pretty-prints the payload over many lines; a single JSON line after
// other output is read too), else nothing. Exit 0 either way: a
// ticket that cannot be read is "no size from the ticket", never an error, and the
// caller records "unknown" without blocking the dispatch.
//
// The fleet binary comes from --bin, $FLEET_BIN, else `fleet`. Node >= 20.10, built-ins only.

const { spawnSync } = require('child_process');

const SIZES = ['XS', 'S', 'M', 'L', 'XL'];

function sizeFromDoc(doc) {
  // The task object may wrap the fields (payload, task, …) and the dispatcher only
  // trusts an exact XS|S|M|L|XL value: anything else reads as "not stated".
  const stack = [doc];
  const seen = new Set();
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== 'object' || seen.has(o)) continue;
    seen.add(o);
    if (Array.isArray(o)) {
      stack.push(...o);
      continue;
    }
    if (typeof o.size === 'string') {
      const up = o.size.trim().toUpperCase();
      if (SIZES.includes(up)) return up;
    }
    stack.push(...Object.values(o));
  }
  return '';
}

// The task object as JSON, else null. `fleet task show --json` pretty-prints the
// payload over many lines AND may print courierd warning lines on stdout before
// or after it (fleet-task-show-json-warnings), so neither the whole text nor
// its last line is reliable: cut from the first `{` to the last `}` and parse
// that span first, then fall back to the whole text / last line.
function parsePayload(stdout) {
  const text = String(stdout == null ? '' : stdout).trim();
  if (!text) return null;
  const open = text.indexOf('{');
  const close = text.lastIndexOf('}');
  if (open >= 0 && close > open) {
    try { return JSON.parse(text.slice(open, close + 1)); } catch { /* next shape */ }
  }
  for (const candidate of [text, text.split(/\r?\n/).pop()]) {
    try {
      return JSON.parse(candidate);
    } catch { /* next shape */ }
  }
  return null;
}

function main(argv) {
  const id = argv.find((a) => !a.startsWith('--'));
  if (!id || id === 'none') return 0;
  const binFlag = argv.indexOf('--bin');
  const bin = binFlag >= 0 && argv[binFlag + 1] ? argv[binFlag + 1] : (process.env.FLEET_BIN || 'fleet');
  const r = spawnSync(bin, ['task', 'show', id, '--json'], {
    encoding: 'utf8',
    timeout: 10000,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string' || r.stdout.trim() === '') return 0;
  const doc = parsePayload(r.stdout);
  // The task's own top-level size wins over any nested object's.
  const size = sizeFromDoc({ size: doc?.size }) || sizeFromDoc(doc);
  if (size) process.stdout.write(`${size}\n`);
  return 0;
}

module.exports = { main, sizeFromDoc, parsePayload };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
