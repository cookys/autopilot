#!/usr/bin/env node
'use strict';
// Read the current project's open cards whose recorded opener is not the PM seat.
const { projectScopeFiles, readEntries } = require('./open-decision.js');
const { pmAddress, MISSING } = require('./lib/pm-address.js');
const pm = pmAddress();
if (!pm) { console.error(`list-lane-cards: ${MISSING}`); process.exit(1); }
const cards = projectScopeFiles(process.cwd(), {}).flatMap((file) => readEntries(file))
  .map((card) => ({ id: card.id, opener: card.asker || card.opener, question: card.question.split(/\r?\n/)[0] }))
  .filter((card) => card.opener && card.opener !== pm);
if (process.argv.includes('--json')) console.log(JSON.stringify(cards));
else for (const card of cards) console.log(`${card.id}\t${card.opener}\t${card.question}`);
