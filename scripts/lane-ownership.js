#!/usr/bin/env node
// scripts/lane-ownership.js — who owns a piece of work, from references/lane-ownership.json.
//   node scripts/lane-ownership.js check --lane <lane> --text "<task text>" [--path <p>]... [--repo <name>] [--json]
// Verdict: `ok` (this lane scores highest, or nothing matches: unknown is never a misroute),
// `misroute` (another lane scores strictly higher; owner printed). Exit 0 ok, 2 misroute, 1 usage.
// Scoring: +2 per path prefix hit, +1 per topic keyword hit (case-insensitive substring).
// A merge-review ask (table.merge_review) is owned by the repo's lane instead of the top score.
'use strict';
const fs = require('fs');
const path = require('path');

const TABLE = path.join(__dirname, '..', 'references', 'lane-ownership.json');

function load(file = TABLE) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function score(lane, text, paths) {
  const low = String(text || '').toLowerCase();
  let s = 0;
  const hits = [];
  for (const t of lane.topics || []) if (low.includes(t.toLowerCase())) { s += 1; hits.push(t); }
  const pool = [...paths, ...(String(text || '').match(/[\w./-]+\/[\w./-]*/g) || [])];
  for (const p of lane.paths || []) if (pool.some((q) => q.replace(/^\.?\//, '').startsWith(p))) { s += 2; hits.push(p); }
  return { lane: lane.lane, member: lane.member, score: s, hits };
}

// The lane that owns a merge-review ask (table.merge_review), or null when the text is not one or no repo is known.
function mergeReviewOwner(table, text, scored, repo) {
  const rule = table.merge_review;
  if (!rule || !rule.markers.some((m) => new RegExp(m).test(String(text || '')))) return null;
  const low = String(text || '').toLowerCase();
  const name = repo
    || (table.lanes.find((l) => low.includes(`${l.lane} repo`) || low.includes(`${l.lane} 本地分支`)) || {}).lane
    || (scored.some((x) => x.hits.some((h) => table.lanes.some((l) => l.paths.includes(h)))) ? rule.paths_repo : null);
  return scored.find((x) => x.lane === name) || null;
}

function check(table, lane, text, paths = [], repo = null) {
  const scored = table.lanes.map((l) => score(l, text, paths)).sort((a, b) => b.score - a.score);
  const mine = scored.find((x) => x.lane === lane);
  if (!mine) throw new Error(`unknown lane: ${lane}`);
  const reviewer = mergeReviewOwner(table, text, scored, repo);
  if (reviewer) {
    return reviewer.lane === lane
      ? { verdict: 'ok', lane, owner: lane, scores: scored }
      : { verdict: 'misroute', lane, owner: reviewer.lane, member: reviewer.member, scores: scored };
  }
  const top = scored[0];
  if (top.lane !== lane && top.score > mine.score) {
    return { verdict: 'misroute', lane, owner: top.lane, member: top.member, scores: scored };
  }
  return { verdict: 'ok', lane, owner: mine.score > 0 ? lane : null, scores: scored };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const a = { paths: [] };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--lane') a.lane = rest[++i];
    else if (rest[i] === '--text') a.text = rest[++i];
    else if (rest[i] === '--path') a.paths.push(rest[++i]);
    else if (rest[i] === '--repo') a.repo = rest[++i];
    else if (rest[i] === '--json') a.json = true;
  }
  if (cmd !== 'check' || !a.lane || a.text === undefined) {
    process.stderr.write('usage: lane-ownership.js check --lane <lane> --text <text> [--path <p>]... [--repo <name>] [--json]\n');
    return 1;
  }
  const r = check(load(), a.lane, a.text, a.paths, a.repo);
  process.stdout.write(a.json ? JSON.stringify(r) + '\n'
    : r.verdict === 'ok' ? `ok ${a.lane}\n` : `misroute: belongs to ${r.owner} (${r.member}); reply misroute, do not start\n`);
  return r.verdict === 'ok' ? 0 : 2;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { load, check, score };
