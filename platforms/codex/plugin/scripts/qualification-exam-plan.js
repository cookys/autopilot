#!/usr/bin/env node
'use strict';
// scripts/qualification-exam-plan.js — which seats a named engine is scheduled to be examined on.
//
// Operator rule (Fleet task 01M9FM36FCZNQ3D2TN5HBVSE8B): "Meta Muse Ember 1.1 不只考實作席,
// 所有席位都排下去考" — a new engine is not examined on the implementer seat alone. Every seat
// goes on the schedule, so a seat that CANNOT be examined is visible instead of silently absent.
//
// USAGE:
//   node scripts/qualification-exam-plan.js --engine <model id> [--json]
//   node scripts/qualification-exam-plan.js --help
//
// Every list is READ from the module that owns it, never baked in here:
//   dispatch seats  scripts/lib/routing-table.json `roles` keys — the single-seat table
//                   resolve-dispatch.sh resolves --role against (foreman, reviewer, hands,
//                   test-runner, …). Its `tree_roles` table is a different set (depth-1 tree
//                   seats: sub-orchestrator, judge, synthesizer, …) and is NOT this schedule.
//   suites          CORPUS_VERSION_ROLES in scripts/engine-qualify.js — the roles that actually
//                   ship an exam suite/corpus. One source, so a new suite appears here the
//                   moment it lands.
//
// A suite-bearing seat that is NOT a dispatch seat (owner, brain, consult, discuss,
// verification_author) is printed in its own group rather than dropped: it is a seat the repo
// examines, and leaving it out would repeat the very mistake this schedule exists to fix.
//
// A seat with no suite prints `no_suite` and is named again on the trailing `no_suite:` line.
// This script NEVER invents a suite, NEVER runs an exam, and spends nothing: it reads two
// constants and prints. No credential is read and no key is printed.
//
// EXIT CODES: 0 success · 1 an owning list is missing/empty · 2 usage error.

const ENGINE_TOKEN = /^[A-Za-z0-9._/:@-]+$/;

const DISPATCH_SOURCE = 'scripts/lib/routing-table.json roles';
const SUITE_SOURCE = 'scripts/engine-qualify.js CORPUS_VERSION_ROLES';

function usage(exitCode, message) {
  if (message) process.stderr.write(`qualification-exam-plan: ${message}\n`);
  process.stderr.write('usage: node scripts/qualification-exam-plan.js --engine <model id> [--json]\n');
  process.exit(exitCode === undefined ? 2 : exitCode);
}

function parseArgs(argv) {
  const opts = { engine: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') usage(0);
    if (arg === '--engine') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) usage(2, 'missing value for --engine');
      opts.engine = value;
      i += 1;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    usage(2, `unknown argument: ${arg}`);
  }
  if (!opts.engine) usage(2, 'missing --engine');
  if (!ENGINE_TOKEN.test(opts.engine)) {
    usage(2, `invalid --engine value (only [A-Za-z0-9._/:@-] allowed): ${opts.engine}`);
  }
  return opts;
}

// The seats and the suites, both read from their owning module. Throws (exit 1) when a source is
// unreadable — a plan built from a fallback list would be a claim about a table nobody read.
function readSeatsAndSuites() {
  const { load } = require('./lib/routing-table');
  const { CORPUS_VERSION_ROLES } = require('./engine-qualify');
  const table = load();
  const dispatchRoles = table && table.roles ? Object.keys(table.roles) : [];
  if (dispatchRoles.length === 0) {
    throw new Error('routing-table.json has no `roles` keys — refusing to plan an empty seat list');
  }
  if (!Array.isArray(CORPUS_VERSION_ROLES) || CORPUS_VERSION_ROLES.length === 0) {
    throw new Error('engine-qualify.js exports no CORPUS_VERSION_ROLES — refusing to guess which roles have a suite');
  }
  const suites = new Set(CORPUS_VERSION_ROLES);
  const rows = dispatchRoles.map((role) => ({ role, group: 'dispatch', suite: suites.has(role) ? role : null }));
  // Suite-bearing seats outside the dispatch table: examined seats, not dispatch roles.
  for (const role of CORPUS_VERSION_ROLES) {
    if (!suites.has(role) || dispatchRoles.includes(role)) continue;
    rows.push({ role, group: 'exam-only', suite: role });
  }
  return { rows, roleSource: DISPATCH_SOURCE, suiteSource: SUITE_SOURCE };
}

function main(argv) {
  const opts = parseArgs(argv);
  const { rows, roleSource, suiteSource } = readSeatsAndSuites();
  const dispatch = rows.filter((r) => r.group === 'dispatch');
  const examOnly = rows.filter((r) => r.group === 'exam-only');
  const scheduled = rows.filter((r) => r.suite);
  const noSuite = rows.filter((r) => !r.suite);

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({
      engine: opts.engine,
      role_source: roleSource,
      suite_source: suiteSource,
      seats: rows.map((r) => ({ role: r.role, group: r.group, suite: r.suite, scheduled: Boolean(r.suite) })),
      scheduled_roles: scheduled.map((r) => r.role),
      no_suite_roles: noSuite.map((r) => r.role),
      dispatch_roles: dispatch.map((r) => r.role),
    }, null, 2)}\n`);
    return 0;
  }

  const out = [];
  out.push(`engine: ${opts.engine}`);
  out.push(`seats: ${rows.length} (${scheduled.length} with a shipped suite, ${noSuite.length} no_suite)`);
  out.push(`seat list: ${roleSource}`);
  out.push(`suite list: ${suiteSource}`);
  const pad = (s) => s.padEnd(20);
  const line = (r) => `  ${pad(r.role)} ${r.suite ? `suite   ${r.suite}` : 'no_suite'}`;
  out.push(`dispatch seats (${dispatch.length}):`);
  for (const r of dispatch) out.push(line(r));
  if (examOnly.length > 0) {
    out.push(`exam seats outside the dispatch table (${examOnly.length}, shipped suite, not a dispatch role):`);
    for (const r of examOnly) out.push(line(r));
  }
  // The seats that CANNOT be examined are the point of the schedule: printed, never filled in.
  out.push(noSuite.length === 0
    ? 'no_suite: (none — every seat has a shipped suite)'
    : `no_suite (no shipped suite; not scheduled, no question invented): ${noSuite.map((r) => r.role).join(' ')}`);
  process.stdout.write(`${out.join('\n')}\n`);
  return 0;
}

try {
  process.exit(main(process.argv.slice(2)));
} catch (error) {
  process.stderr.write(`qualification-exam-plan: ${error && error.message ? error.message : String(error)}\n`);
  process.exit(1);
}

module.exports = { readSeatsAndSuites, parseArgs, ENGINE_TOKEN };