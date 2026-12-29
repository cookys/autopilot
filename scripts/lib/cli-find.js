'use strict';
// `autopilot find` — read-only lookup over references/lookup-commands.json.
// No fleet/autopilot command is executed; the table is data only, so adding a
// row never touches this file. Matching is case-insensitive substring over
// category + want + command + sees + keywords; every query term must match.
const fs = require('node:fs');
const path = require('node:path');

function defaultLookupPath() {
  return path.resolve(__dirname, '..', '..', 'references', 'lookup-commands.json');
}

function loadLookup(file) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!doc || !Array.isArray(doc.entries) || doc.entries.length === 0
      || !Array.isArray(doc.categories) || doc.categories.length === 0) {
    throw new Error('lookup table must have non-empty categories[] and entries[]');
  }
  for (const e of doc.entries) {
    if (!e || typeof e.category !== 'string' || typeof e.want !== 'string'
        || typeof e.command !== 'string' || typeof e.sees !== 'string'
        || !Array.isArray(e.keywords)) {
      throw new Error('every lookup entry needs category, want, command, sees, keywords[]');
    }
    if (!doc.categories.includes(e.category)) {
      throw new Error(`lookup entry category not declared: ${e.category}`);
    }
  }
  return doc;
}

function searchable(e) {
  return [e.category, e.want, e.command, e.sees, ...e.keywords].join(' ').toLowerCase();
}

function closestCategory(doc, terms) {
  // Most shared characters between the query and the category name; first
  // category wins ties (stable, deterministic).
  let best = doc.categories[0];
  let bestScore = -1;
  for (const c of doc.categories) {
    const hay = c.toLowerCase();
    const score = terms.reduce((n, t) => n + [...t].filter((ch) => hay.includes(ch)).length, 0);
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function installRoot() {
  // This file lives at <install>/scripts/lib/cli-find.js, so the install root
  // is derived from the program's own location, never hardcoded.
  return path.resolve(__dirname, '..', '..');
}

function absolutizeCommand(command, root = installRoot()) {
  return command.replace(/(^|[\s'"])(scripts|bin)\/([A-Za-z0-9._/-]+)/g, (_m, pre, dir, rest) => {
    const abs = path.join(root, dir, rest);
    // Quote whenever the path holds anything outside the shell-safe set
    // (A-Za-z0-9_./-), so the printed path pastes into a shell unchanged;
    // a literal single quote inside the path becomes '\''.
    return pre + (/[^A-Za-z0-9_./-]/.test(abs) ? `'${abs.replace(/'/g, `'\\''`)}'` : abs);
  });
}

function formatEntry(e) {
  return `${e.want}｜${absolutizeCommand(e.command)}｜${e.sees}`;
}

function run(argv, { stdout = process.stdout, stderr = process.stderr, lookupPath = defaultLookupPath() } = {}) {
  let doc;
  try {
    doc = loadLookup(lookupPath);
  } catch (err) {
    stderr.write(`find: cannot load lookup table: ${err.message}\n`);
    return 1;
  }
  const terms = argv.map((a) => a.toLowerCase()).filter(Boolean);
  // Keywords were given but every one is empty or whitespace-only: that is a
  // user error, not a request for the whole table. (filter(Boolean) above only
  // drops '', so a whitespace-only keyword needs its own check.)
  if (argv.length > 0 && argv.every((a) => a.trim() === '')) {
    stderr.write('find: 關鍵字是空字串或只有空白，沒有東西可比對；不帶參數執行 autopilot find 可看整張表。\n');
    return 1;
  }
  if (terms.length === 0) {
    for (const cat of doc.categories) {
      stdout.write(`[${cat}]\n`);
      for (const e of doc.entries.filter((x) => x.category === cat)) stdout.write(`${formatEntry(e)}\n`);
    }
    return 0;
  }
  const hits = doc.entries.filter((e) => {
    const hay = searchable(e);
    return terms.every((t) => hay.includes(t));
  });
  if (hits.length === 0) {
    stdout.write(`沒有登記：${argv.join(' ')}\n最接近的類別：${closestCategory(doc, terms)}\n下一步：執行 autopilot find（不帶關鍵字）可看整張表，或換另一種語言的關鍵字再試。\n`);
    return 1;
  }
  for (const e of hits) stdout.write(`${formatEntry(e)}\n`);
  return 0;
}

if (require.main === module) process.exit(run(process.argv.slice(2)));
module.exports = { loadLookup, run, closestCategory, defaultLookupPath, installRoot, absolutizeCommand };
