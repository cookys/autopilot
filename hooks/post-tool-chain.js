#!/usr/bin/env node
/**
 * post-tool-chain — the PostToolUse chain.
 *
 * `--parallel <stem>...` (the hooks.json registration, i.e. the formerly parallel set): one process, the hooks run one
 * after another in a single executor thread, each with its own matcher and time cap (a stuck one is abandoned and a new
 * executor continues); outputs merged into one (see mergeResults in the lib). One thread per hook cost more CPU than
 * one process per hook.
 * Without `--parallel`: the sequential observer chain (BL-0241); argv = observer stems, default MEMBERS.
 */
'use strict';

const {
  MEMBERS, PARALLEL_MEMBERS, runChain, runParallel, readStdin, writeAll
} = require('./post-tool-chain-lib.js');

const argv = process.argv.slice(2);
if (argv[0] === '--parallel') {
  const members = argv.slice(1);
  const bad = members.filter((s) => !PARALLEL_MEMBERS.includes(s));
  if (bad.length > 0) {
    process.stderr.write(`post-tool-chain: unknown member(s): ${bad.join(', ')}\n`);
    process.exit(0);
  }
  runParallel({ stdin: readStdin(), members: members.length ? members : PARALLEL_MEMBERS })
    .then(({ code, out, err }) => {
      writeAll(1, out);
      writeAll(2, err);
      process.exit(code);
    });
} else {
  const bad = argv.filter((s) => !MEMBERS.includes(s));
  if (bad.length > 0) {
    process.stderr.write(`post-tool-chain: unknown member(s): ${bad.join(', ')}\n`);
    process.exit(0); // fail-open: a mis-wired registration must not block the tool call
  }

  process.exit(runChain({ stdin: readStdin(), members: argv.length ? argv : MEMBERS }));
}