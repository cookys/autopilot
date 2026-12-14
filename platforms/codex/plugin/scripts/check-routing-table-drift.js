#!/usr/bin/env node
'use strict';
// check-routing-table-drift.js — verify references/model-routing.md Default Routing Table
// matches scripts/lib/routing-table.json, in BOTH directions:
//   - every role row in the md table (Role | Model | Mode) agrees with the json `roles`
//     entry (model AND mode);
//   - every role defined in the json `roles` has a row in the md table.
// The generated block also carries the CP dispatch table (Type | Default | ...), which is
// NOT a role table: its rows are skipped here (scripts/sync-model-routing.sh generates it
// from `cp_types` and byte-checks it separately).
// Exits 0 on match, 1 on drift.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_MD = path.join(ROOT, 'references', 'model-routing.md');
const DEFAULT_TABLE = path.join(__dirname, 'lib', 'routing-table.json');

// The generated block may hold the role table and the CP table (### CP dispatch defaults).
// Only rows before the CP heading are role rows.
const CP_HEADING = /^###\s+CP dispatch defaults\b/;

function parseDefaultTable(mdText) {
  const lines = mdText.split(/\r?\n/);
  let inSection = false;
  let inTable = false;
  let inCp = false;
  const rows = [];

  for (const line of lines) {
    if (/^##\s+Default Routing Table\b/.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection && /^##\s+/.test(line)) {
      break;
    }
    if (!inSection) continue;
    if (CP_HEADING.test(line)) {
      inCp = true;
      inTable = false; // the CP table is not a role table
      continue;
    }
    if (inCp) continue;

    if (/^\|/.test(line)) {
      if (!inTable) {
        inTable = true;
        continue; // header row
      }
      if (/^\|[\s-|]+\|$/.test(line)) continue; // separator row
      const cols = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cols.length >= 2) {
        const role = cols[0].replace(/\*\*/g, '').trim();
        const model = cols[1].replace(/`/g, '').trim();
        const mode = cols.length >= 3 ? cols[2].replace(/`/g, '').trim() : '';
        if (role) rows.push({ role, model, mode });
      }
    } else if (inTable && line.trim() === '') {
      // A blank line ends the role table. In the generated layout the blank line
      // between the role table and the CP heading also ends the scan of role rows;
      // the CP_HEADING branch above keeps any later CP table out of the rows.
      break;
    }
  }
  return rows;
}

function checkDrift(mdPath = DEFAULT_MD, tablePath = DEFAULT_TABLE) {
  const mdText = fs.readFileSync(mdPath, 'utf8');
  const table = JSON.parse(fs.readFileSync(tablePath, 'utf8'));
  const roles = table.roles || {};
  const mdRows = parseDefaultTable(mdText);

  const errors = [];
  if (mdRows.length === 0) {
    errors.push(`No role rows found in Default Routing Table of ${mdPath}`);
  }
  const seen = new Set();
  for (const { role, model, mode } of mdRows) {
    seen.add(role);
    if (!Object.prototype.hasOwnProperty.call(roles, role)) {
      errors.push(`Role "${role}" in ${mdPath} is missing from ${tablePath}`);
      continue;
    }
    if (roles[role].model !== model) {
      errors.push(`Drift for role "${role}": md has "${model}", routing-table.json has "${roles[role].model}"`);
    }
    if (roles[role].mode !== mode) {
      errors.push(`Drift for role "${role}" mode: md has "${mode}", routing-table.json has "${roles[role].mode}"`);
    }
  }
  // Reverse direction: a role the json defines must have an md row. Without this the
  // md-only loop below never notices a dropped row (the table simply shrinks).
  for (const role of Object.keys(roles)) {
    if (!seen.has(role)) {
      errors.push(`Role "${role}" is defined in ${tablePath} but has no row in the Default Routing Table of ${mdPath}`);
    }
  }
  return errors;
}

function main(argv) {
  let mdPath = process.env.AUTOPILOT_MODEL_ROUTING_MD || DEFAULT_MD;
  let tablePath = process.env.AUTOPILOT_ROUTING_TABLE_PATH || DEFAULT_TABLE;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--md' && argv[i + 1]) { mdPath = argv[++i]; }
    else if (argv[i] === '--table' && argv[i + 1]) { tablePath = argv[++i]; }
  }
  const errors = checkDrift(mdPath, tablePath);
  if (errors.length > 0) {
    for (const err of errors) {
      process.stderr.write(`DRIFT: ${err}\n`);
    }
    return 1;
  }
  process.stdout.write('OK: references/model-routing.md matches scripts/lib/routing-table.json\n');
  return 0;
}

module.exports = { parseDefaultTable, checkDrift };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
