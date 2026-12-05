#!/usr/bin/env node
'use strict';

// scripts/lib/qc-verdict-check.js — does one .qc/<sha>.verdict.json count as qc-gate evidence?
//
// Called by scripts/lib/qc-evidence.sh (artifact | either). Exit 0 counts, exit 1 does not
// (reason on stderr). A file with no basis, or a basis other than pm_adjudicated, counts
// the way the gate always has: the caller already checked that the file exists. Only
// basis "pm_adjudicated" is strict: non-empty pm_message_id of 26 uppercase letters or
// digits, positive integer generation_cap, and numeric generation >= generation_cap.
//
// Usage: node scripts/lib/qc-verdict-check.js <verdict.json>

const fs = require('fs');

const MSG_ID = /^[A-Z0-9]{26}$/;

function fail(reason) {
  process.stderr.write(`qc-verdict-check: ${reason}\n`);
  process.exit(1);
}

function main() {
  const file = process.argv[2];
  if (!file || process.argv.length !== 3) fail('usage: qc-verdict-check.js <verdict.json>');

  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    fail(`unreadable: ${err.code || 'error'}`);
  }

  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    process.exit(0);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Object.prototype.hasOwnProperty.call(doc, 'basis')) {
    process.exit(0);
  }
  if (doc.basis !== 'pm_adjudicated') process.exit(0);

  if (typeof doc.pm_message_id !== 'string' || doc.pm_message_id.length !== 26 || !MSG_ID.test(doc.pm_message_id)) {
    fail('pm_adjudicated requires pm_message_id of 26 uppercase letters or digits');
  }
  if (typeof doc.generation_cap !== 'number' || !Number.isInteger(doc.generation_cap) || doc.generation_cap < 1) {
    fail('pm_adjudicated requires a positive integer generation_cap');
  }
  if (typeof doc.generation !== 'number' || !Number.isFinite(doc.generation) || doc.generation < doc.generation_cap) {
    fail('pm_adjudicated requires numeric generation >= generation_cap');
  }
  process.exit(0);
}

main();
