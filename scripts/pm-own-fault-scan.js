#!/usr/bin/env node
'use strict';
// Scan complete turns in a bounded transcript tail: --transcript PATH [--tail-mb N].
const { readTail, parse, splitTurns, judge } = require('../hooks/lib/pm-own-fault-judge.js');

function main(args) {
  let transcript, tailMb = 8;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--transcript' && args[i + 1]) transcript = args[++i];
    else if (args[i] === '--tail-mb' && args[i + 1]) tailMb = Number(args[++i]);
    else throw new Error('usage: --transcript PATH [--tail-mb N]');
  }
  const maxBytes = tailMb * 1024 * 1024;
  if (!transcript || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('usage: --transcript PATH [--tail-mb N]');
  const turns = splitTurns(parse(readTail(transcript, maxBytes)));
  let hits = 0;
  turns.forEach((turn, index) => {
    const result = judge(turn);
    if (!result.phrase) return;
    hits++;
    console.log(JSON.stringify({ turn: index + 1, phrase: result.phrase, excerpt: result.excerpt, has_mechanism: result.has_mechanism }));
  });
  console.log(JSON.stringify({ total_turns: turns.length, hits }));
}
try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
