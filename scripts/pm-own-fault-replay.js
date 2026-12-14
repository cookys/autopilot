#!/usr/bin/env node
'use strict';
// Offline replay of synthetic or explicitly supplied transcripts; output contains phrases only.
const fs = require('fs');
const { parse, splitTurns, judge } = require('../hooks/lib/pm-own-fault-judge.js');
function main(files) {
  if (!files.length) throw new Error('usage: pm-own-fault-replay.js <transcript.jsonl>...');
  const out = { turns: 0, flagged: 0, flagged_with_mechanism: 0, samples: [] };
  for (const file of files) for (const turn of splitTurns(parse(fs.readFileSync(file, 'utf8')))) {
    const index = out.turns++; const result = judge(turn);
    if (result.phrase) { out.flagged++; if (result.has_mechanism) out.flagged_with_mechanism++; out.samples.push({ turn_index: index, phrase: result.phrase }); }
  }
  return out;
}
if (require.main === module) { try { process.stdout.write(JSON.stringify(main(process.argv.slice(2))) + '\n'); } catch (e) { process.stderr.write(e.message + '\n'); process.exitCode = 1; } }
module.exports = { main };
