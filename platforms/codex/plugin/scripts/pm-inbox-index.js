#!/usr/bin/env node
'use strict';

// pm-inbox-index.js — print the PM unread inbox as an index instead of a full dump.
//   node scripts/pm-inbox-index.js [--max-summary N] [--no-spill] [--json]
// Operator words and decision items stay in full; the rest become one line each (see scripts/lib/pm-inbox-index.js).
// Knobs: config `pm_inbox_index.max_summary` (default 80) / env AUTOPILOT_PM_INBOX_INDEX=off prints the old full JSON.
// Exit codes: 0 ok | 2 usage | adapter exit code on adapter failure.

const { createAdapter } = require('./lib/pm-inbox-adapter.js');
const { renderIndex, DEFAULT_MAX_SUMMARY } = require('./lib/pm-inbox-index.js');

function configMax() {
  try {
    const { configPath } = require('./lib/config-path.js');
    const cfg = JSON.parse(require('fs').readFileSync(configPath({ env: process.env }), 'utf8'));
    const n = cfg && cfg.pm_inbox_index && cfg.pm_inbox_index.max_summary;
    return Number.isInteger(n) ? n : DEFAULT_MAX_SUMMARY;
  } catch { return DEFAULT_MAX_SUMMARY; }
}

function main(argv, env) {
  let max = configMax();
  let spill = true;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--max-summary') max = Number(argv[++i]);
    else if (argv[i] === '--no-spill') spill = false;
    else if (argv[i] === '--json') json = true;
    else { process.stderr.write(`pm-inbox-index: unknown option ${argv[i]}\n`); return 2; }
  }
  let items;
  try {
    items = createAdapter(env).listUnread();
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return err.exitCode || 1;
  }
  if (!Array.isArray(items)) {
    process.stderr.write('pm-inbox-index: adapter returned a non-array inbox; refusing to index\n');
    return 1;
  }
  if (String(env.AUTOPILOT_PM_INBOX_INDEX || '').toLowerCase() === 'off') {
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
    return 0;
  }
  const r = renderIndex(items, { maxSummary: max, spill, env });
  process.stdout.write(json ? `${JSON.stringify(r)}\n` : `${r.text || '(inbox empty)'}\n`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2), process.env));
module.exports = { main };
