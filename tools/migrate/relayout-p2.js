#!/usr/bin/env node
'use strict';
// relayout-p2.js -- generator for the 3.0.0 relayout phase P2 "evidence move" (plan section 3, P2; registry rule 8).
// Node built-ins only. Dry-run by default: prints the move list and counts and changes nothing.
//
//   relayout-p2.js [--root <dir>] [--apply] [--out-dir <dir>] [--list]
//     --root     git work tree to read (default: the repo around the cwd)
//     --list     print every move (default prints the first 10 per group plus counts)
//     --out-dir  also write layout-map.json ({ "<old path>": "<new path>" }) there
//     --apply    git mv every planned file (never commits). Refused (exit 1, nothing moved) while the plan has any problem.
//
// Destinations (one-to-one renames, directory structure under the evidence dir is kept):
//   docs/plans/evidence/<rest>                                 -> evidence/<rest>
//   docs/plans/_archive/<ym>/evidence/<rest>                   -> evidence/_archive/plans/<ym>/<rest>
//   docs/projects/_archive/<ym>/<slug>/evidence/<rest>         -> evidence/_archive/projects/<ym>/<slug>/<rest>
// Stays put (KEEP): the D9.7 capability receipt, which dispatch-hetero.sh, dispatch-review.sh and sync-codex-plugin-skills.sh hard-code.
// Problems (reported, nothing moved): a tracked file under docs/ with an `evidence` path segment that none of the three shapes claims
//   (wrong layout); two sources mapping to one destination; a destination that already exists while its source is still there.
// Idempotent: once moved, the sources no longer exist, the plan is empty ("already migrated"), exit 0, nothing written.
// Not in scope: rewriting references to moved paths, the evidence-writer wiring and leak-guard rules (later P2 lanes).
//
// Exit: 0 ok (plan clean, or applied), 1 plan has problems (apply refused), 2 bad input.

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

class InputError extends Error {}

const KEEP = {
  'docs/projects/_archive/2026/08/2026-08-04-platform-capability-trigger-activation/evidence/platform-capabilities.json':
    'D9.7: hard-coded by dispatch-hetero.sh, dispatch-review.sh and sync-codex-plugin-skills.sh; the C2 lane decides its future',
};
const SHAPES = [
  { group: 'plans/evidence', re: /^docs\/plans\/evidence\/(.+)$/, to: (m) => `evidence/${m[1]}` },
  { group: 'plans/_archive', re: /^docs\/plans\/_archive\/(.+?)\/evidence\/(.+)$/, to: (m) => `evidence/_archive/plans/${m[1]}/${m[2]}` },
  { group: 'projects/_archive', re: /^docs\/projects\/_archive\/(.+?)\/evidence\/(.+)$/, to: (m) => `evidence/_archive/projects/${m[1]}/${m[2]}` },
];
const HAS_EVIDENCE_SEGMENT = /^docs\/(?:.+\/)?evidence\//;

function parseArgs(argv) {
  const o = { flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply' || a === '--list') { o.flags.add(a.slice(2)); continue; }
    if (a === '--root' || a === '--out-dir') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new InputError(`${a} needs a value`);
      o[a.slice(2)] = v; i++; continue;
    }
    throw new InputError(`unknown argument ${a}`);
  }
  return o;
}

function git(root, args) {
  return cp.execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
}

function plan(root) {
  const tracked = git(root, ['ls-files', '-z']).split('\0').filter(Boolean).sort();
  const trackedSet = new Set(tracked);
  const moves = []; const kept = []; const problems = [];
  const byDest = new Map();
  for (const file of tracked) {
    if (!HAS_EVIDENCE_SEGMENT.test(file)) continue;
    if (KEEP[file]) { kept.push({ path: file, reason: KEEP[file] }); continue; }
    const shape = SHAPES.find((s) => s.re.test(file));
    if (!shape) { problems.push({ kind: 'wrong-layout', path: file, detail: 'evidence path segment under docs/ that no P2 shape claims' }); continue; }
    const to = shape.to(file.match(shape.re));
    moves.push({ from: file, to, group: shape.group });
    if (byDest.has(to)) problems.push({ kind: 'collision', path: file, detail: `same destination as ${byDest.get(to)}: ${to}` });
    else byDest.set(to, file);
    if (trackedSet.has(to) || fs.existsSync(path.join(root, to))) problems.push({ kind: 'dest-exists', path: file, detail: `destination already exists: ${to}` });
  }
  return { moves, kept, problems };
}

function summarize(p, list) {
  const out = [];
  const groups = {};
  for (const m of p.moves) (groups[m.group] = groups[m.group] || []).push(m);
  for (const g of Object.keys(groups).sort()) {
    out.push(`[${g}] ${groups[g].length} files`);
    for (const m of list ? groups[g] : groups[g].slice(0, 10)) out.push(`  ${m.from} -> ${m.to}`);
    if (!list && groups[g].length > 10) out.push(`  ... ${groups[g].length - 10} more (use --list)`);
  }
  for (const k of p.kept) out.push(`KEEP ${k.path}  (${k.reason})`);
  for (const q of p.problems) out.push(`PROBLEM ${q.kind}: ${q.path}  (${q.detail})`);
  out.push(`summary: moves=${p.moves.length} keep=${p.kept.length} problems=${p.problems.length}` +
    (p.moves.length === 0 && p.problems.length === 0 ? ' (nothing to move: already migrated)' : ''));
  return out.join('\n');
}

function main(argv) {
  const o = parseArgs(argv);
  const root = path.resolve(o.root || git(process.cwd(), ['rev-parse', '--show-toplevel']).trim());
  if (!fs.existsSync(root)) throw new InputError(`--root ${root} does not exist`);
  const p = plan(root);
  console.log(summarize(p, o.flags.has('list')));
  if (o['out-dir']) {
    fs.mkdirSync(o['out-dir'], { recursive: true });
    const map = {}; for (const m of p.moves) map[m.from] = m.to;
    fs.writeFileSync(path.join(o['out-dir'], 'layout-map.json'), JSON.stringify(map, null, 2) + '\n');
  }
  if (!o.flags.has('apply')) return p.problems.length ? 1 : 0;
  if (p.problems.length) { console.error('apply refused: the plan has problems; nothing moved'); return 1; }
  for (const m of p.moves) {
    fs.mkdirSync(path.dirname(path.join(root, m.to)), { recursive: true });
    git(root, ['mv', m.from, m.to]);
  }
  console.log(`applied: ${p.moves.length} files moved (not committed)`);
  return 0;
}

if (require.main === module) {
  try { process.exit(main(process.argv.slice(2))); }
  catch (e) {
    if (e instanceof InputError || e.status !== undefined) { console.error('relayout-p2: ' + (e.stderr || e.message)); process.exit(2); }
    throw e;
  }
}
module.exports = { plan, main, KEEP };
