#!/usr/bin/env node
'use strict';
// residue-list-only.js — the ONLY automatic residue time-point runner.
//
// Runs `repo-residue-sweep.js reap --auto --dry-run --json` (never --yes, never
// deletes), throttled to once per repo per 10 minutes via a stamp file's mtime,
// and appends one compacted JSON line per run to
// <stateDir>/residue-would-remove.jsonl (stateDir from lib/state-dir.js — the
// existing state-dir resolver, not a hand-built path). The log rotates once,
// to .old, when it exceeds 5 MiB before an append.
//
// Usage: node scripts/residue-list-only.js --repo <dir> [--integration-ref <ref>]
// Exit is always 0 on a judged/throttled run; a sweep failure writes no line.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { stateDir } = require('./lib/state-dir.js');

const THROTTLE_MS = 10 * 60 * 1000;
const MAX_PATHS = 50;
const ROTATE_BYTES = 5 * 1024 * 1024;

function parseArgs(argv) {
  const out = { repo: null, integrationRef: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo') out.repo = argv[++i];
    else if (argv[i] === '--integration-ref') out.integrationRef = argv[++i];
    else { process.stderr.write(`residue-list-only: unknown arg ${argv[i]}\n`); process.exit(2); }
  }
  if (!out.repo) { process.stderr.write('residue-list-only: --repo required\n'); process.exit(2); }
  return out;
}

function stampPath(dir, repo) {
  const key = crypto.createHash('sha256').update(path.resolve(repo)).digest('hex').slice(0, 16);
  return path.join(dir, 'residue-dry-run-stamps', `${key}.stamp`);
}

function buildLine(report, repo) {
  const removed = Array.isArray(report.removed) ? report.removed : [];
  const kept = Array.isArray(report.kept) ? report.kept : [];
  const paths = removed.map((r) => r.path).filter(Boolean);
  return {
    ts: report.ran_at || new Date().toISOString(),
    repo,
    would_remove: removed.length,
    kept: kept.length,
    paths_total: paths.length,
    paths: paths.slice(0, MAX_PATHS),
    dry_run: true,
  };
}

function run({ repo, integrationRef, env = process.env, scriptsDir = __dirname, now = Date.now() } = {}) {
  const dir = stateDir(env);
  const stamp = stampPath(dir, repo);
  try {
    const st = fs.statSync(stamp);
    if (now - st.mtimeMs < THROTTLE_MS) return { throttled: true };
  } catch (_) { /* no stamp yet: run */ }
  fs.mkdirSync(path.dirname(stamp), { recursive: true });
  // Claim the window before sweeping so concurrent dispatch ends do not duplicate.
  fs.writeFileSync(stamp, `${now}\n`);
  fs.utimesSync(stamp, new Date(now), new Date(now));
  const argv = ['reap', '--auto', '--dry-run', '--json', '--repo', repo];
  if (integrationRef) argv.push('--integration-ref', integrationRef);
  const res = spawnSync(process.execPath, [path.join(scriptsDir, 'repo-residue-sweep.js'), ...argv],
    { encoding: 'utf8', timeout: 115000, maxBuffer: 64 * 1024 * 1024, env });
  if (res.status !== 0 || !res.stdout) return { swept: false, rc: res.status };
  let report;
  try { report = JSON.parse(res.stdout.trim().split('\n').pop()); } catch (_) { return { swept: false, rc: 'unparseable' }; }
  const file = path.join(dir, 'residue-would-remove.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  try {
    if (fs.statSync(file).size > ROTATE_BYTES) fs.renameSync(file, `${file}.old`);
  } catch (_) { /* absent: first append */ }
  fs.appendFileSync(file, `${JSON.stringify(buildLine(report, repo))}\n`);
  return { swept: true, file };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  try { run(args); } catch (_) { /* fail-open: listing only, never changes the caller */ }
  process.exit(0);
}
module.exports = { buildLine, stampPath, run, THROTTLE_MS, MAX_PATHS, ROTATE_BYTES };
