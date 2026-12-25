#!/usr/bin/env node
/**
 * post-tool-chain — the PostToolUse chain.
 *
 * `--parallel <stem>...` (the hooks.json registration, i.e. the formerly parallel set): one process, the hooks run one
 * after another in a single executor thread, each with its own matcher and time cap (a stuck one is abandoned and a new
 * executor continues); outputs merged into one (see mergeResults in the lib). One thread per hook cost more CPU than
 * one process per hook.
 * `--pre <stem>...`: the same executor for the PreToolUse Bash guards (PRE_SPEC); exit 2 from any member blocks, permissionDecision
 * deny > ask > allow; a guard that must finish and did not (guard-progress.js) blocks as well. `AUTOPILOT_HOOK_CHAIN=0` runs every member as its own process again (rollback).
 * Without `--parallel`: the sequential observer chain (BL-0241); argv = observer stems, default MEMBERS.
 */
'use strict';

const {
  MEMBERS, PARALLEL_MEMBERS, PRE_MEMBERS, TOMBSTONED_MEMBERS, runChain, runParallel, readStdin, writeAll, openProgress
} = require('./post-tool-chain-lib.js');
// One {"kind":"proc"} row for this chain process at exit; the executor notes each member that ran
// (hooks/_shared/proc-row.js, 單 01M9V94HT5PSXH5PH9X1P428SF).
const procRow = require('./_shared/proc-row.js').arm('post-tool-chain');

// A removed member's stem (TOMBSTONED_MEMBERS) still arrives from a seat that has not reloaded. It counts as known
// (no "unknown member" line) and is dropped from the run list; its file is a tombstone that would exit 0 anyway.
const isKnown = (known, stem) => known.includes(stem) || TOMBSTONED_MEMBERS.includes(stem);

// `--progress-fd=<n>` comes from fleet-hook-run.sh, which reads the lines when this process did not finish.
const { argv, note } = openProgress(process.argv.slice(2));
if (argv[0] === '--parallel' || argv[0] === '--pre') {
  const event = argv[0] === '--pre' ? 'PreToolUse' : 'PostToolUse';
  const known = event === 'PreToolUse' ? PRE_MEMBERS : PARALLEL_MEMBERS;
  const given = argv.slice(1);
  const bad = given.filter((s) => !isKnown(known, s));
  if (bad.length > 0) {
    process.stderr.write(`post-tool-chain: unknown member(s): ${bad.join(', ')}\n`);
  }
  // Names were given and none remain: run nothing. An empty list must not fall back to every member.
  const members = given.length ? given.filter((s) => known.includes(s)) : known;
  if (given.length && members.length === 0) process.exit(0);
  // Exit code for a --pre chain that finished normally with merged code 1 (a member that need not finish threw): without
  // a progress file, fleet-hook-run.sh reads a plain 1 as "died before finishing" and blocks. The wrapper restores 1, so
  // the caller sees the same code and output as before. Not 0, 1, 2 or 124-159 (timeout, signals);
  // fleet-hook-run.sh's chain_done1_rc is the same number.
  const CHAIN_DONE_1_RC = 160;
  runParallel({ stdin: readStdin(), members, event, note })
    .then(({ code, out, err, onWritten }) => {
      writeAll(1, out);
      onWritten();
      writeAll(2, err);
      note('done');
      procRow.exit = code; // the row carries the code the caller sees, not CHAIN_DONE_1_RC
      process.exit(event === 'PreToolUse' && code === 1 ? CHAIN_DONE_1_RC : code);
    });
} else {
  const bad = argv.filter((s) => !isKnown(MEMBERS, s));
  if (bad.length > 0) {
    process.stderr.write(`post-tool-chain: unknown member(s): ${bad.join(', ')}\n`);
  }
  // Names were given and none remain: run nothing (fail-open). Do not fall back to every member.
  const members = argv.length ? argv.filter((s) => MEMBERS.includes(s)) : MEMBERS;
  if (argv.length && members.length === 0) process.exit(0);
  process.exit(runChain({ stdin: readStdin(), members }));
}