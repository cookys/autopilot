#!/usr/bin/env node
'use strict';
// C4 lint (fleet plan C1-C4: at most 2 courier connections per tool call): lists every direct fleet CLI spawn site
// under hooks/ and exits 1 when a file has a site that scripts/hook-fleet-spawn-allowlist.json does not cover.
//   node scripts/check-hook-fleet-spawns.js [--hooks-dir <dir>] [--allowlist <file>] [--list]
// Allowlist: [{ file: "<path relative to hooks dir>", sites: <max count of matching lines>, reason: "<one line>" }].
// A new site in a listed file raises its count; a new file is a new entry. Adding one means checking the
// per-tool budget in the hook's event chain first (the worst case per tool call must stay at 2 or fewer).
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SPAWN_CALL = /\b(?:spawnSync|execFileSync|execFile|spawn|execSync)\(\s*(?:\(?\s*)?/;
// First argument is literally fleet, or a variable that resolves to the fleet binary (any name, any subcommand).
const FLEET_ARG = /^(?:'fleet'|"fleet"|`fleet|fleet\b|[A-Za-z_.]*FLEET[A-Za-z_.]*|\(env && env\.FLEET_BIN\))/;
const BIN_ARG = /^(?:[A-Za-z_.]*[Bb]in[A-Za-z_]*(?:\([^)]*\))?)\s*,/;
const RUN_FLEET = /\b(?:run|runFleet)\(\s*(?:env\.FLEET_BIN \|\| )?'fleet'/;
// Helpers (scripts/lib and local wrappers) whose body spawns the fleet CLI or the detached outbox drainer.
const HELPERS = ['whoamiSession', 'ownerAddress', 'ownerAddressBudgeted', 'dispatchEnding', 'cachedFleetRead', 'checkTaskOpen',
  'resolvePmGate', 'resolveFleetSeat', 'showTask', 'hubSpawn', 'runFleet', 'runFloor', 'runFleetCached', 'fleetBin',
  'enqueue', 'collectFleetState', 'fleetStateSection', 'fleetCall', 'fleetCallBin',
  // pm-inbox-adapter: listUnread spawns the fleet inbox CLI (review 01M953SYJ2).
  'listUnread'];
const HELPER_CALL = new RegExp(`(?<!function\\s)(?<![A-Za-z0-9_$])(?:${HELPERS.join('|')})\\(|\\b(?:fleetTask|task)\\.(?:show|progress|blocked)\\(|\\b(?:fd|dr|fleetDecision)\\.(?:probe|claim|verify|recall|supportsRecent)\\(`);

function isSite(line, fileHasFleet) {
  const m = SPAWN_CALL.exec(line);
  if (m) {
    const rest = line.slice(m.index + m[0].length);
    if (FLEET_ARG.test(rest) || (fileHasFleet && BIN_ARG.test(rest))) return true;
  }
  return RUN_FLEET.test(line) || HELPER_CALL.test(line);
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'tests' && e.name !== 'node_modules') walk(p, out); }
    else if (e.name.endsWith('.js') && !e.name.endsWith('.test.js')) out.push(p);
  }
  return out;
}

function scan(hooksDir) {
  const found = [];
  for (const file of walk(hooksDir).sort()) {
    const rel = path.relative(hooksDir, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    const fileHasFleet = /fleet/i.test(text);
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (isSite(line, fileHasFleet)) found.push({ file: rel, line: i + 1, text: line.trim().slice(0, 140) });
    });
  }
  return found;
}

function check(hooksDir, allowFile) {
  const allow = JSON.parse(fs.readFileSync(allowFile, 'utf8'));
  const byFile = new Map();
  for (const a of allow) {
    if (!a || typeof a.file !== 'string' || !Number.isInteger(a.sites) || typeof a.reason !== 'string' || !a.reason.trim()) {
      return { ok: false, problems: [`bad allowlist entry (needs file, integer sites, reason): ${JSON.stringify(a)}`], found: [] };
    }
    byFile.set(a.file, a);
  }
  const found = scan(hooksDir);
  const counts = new Map();
  for (const f of found) counts.set(f.file, (counts.get(f.file) || 0) + 1);
  const problems = [];
  for (const [file, n] of counts) {
    const a = byFile.get(file);
    if (!a) problems.push(`${file}: ${n} unlisted fleet spawn site(s), first at line ${found.find((f) => f.file === file).line}`);
    else if (n !== a.sites) problems.push(`${file}: ${n} sites, allowlist says ${a.sites}`);
  }
  for (const [file, a] of byFile) {
    if (!counts.has(file)) problems.push(`${file}: allowlisted for ${a.sites} site(s) but none found (stale entry)`);
  }
  return { ok: problems.length === 0, problems, found };
}

function main(argv) {
  const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const hooksDir = path.resolve(arg('--hooks-dir', path.join(ROOT, 'hooks')));
  const allowFile = path.resolve(arg('--allowlist', path.join(__dirname, 'hook-fleet-spawn-allowlist.json')));
  const r = check(hooksDir, allowFile);
  if (argv.includes('--list')) for (const f of r.found) console.log(`${f.file}:${f.line}: ${f.text}`);
  for (const p of r.problems) console.error(`check-hook-fleet-spawns: ${p}`);
  if (!r.ok) {
    console.error('Add the site to scripts/hook-fleet-spawn-allowlist.json with a reason only after the per-tool spawn budget (2 per tool call) still holds.');
    return 1;
  }
  console.log(`check-hook-fleet-spawns: ${r.found.length} site(s) in ${new Set(r.found.map((f) => f.file)).size} file(s), all allowlisted`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { scan, check };
