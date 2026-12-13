#!/usr/bin/env node
'use strict';

// write-scope.js — the write-scope contract for dispatch-hetero (fleet 01M9K4GCFZ8PE8NF98R6KK0WZ2).
//
// A worker may create or modify ONLY the paths its brief declares. This module is the ONE
// derivation of that check: dispatch-hetero.sh runs the CLI below before its wrapper commit;
// JS callers require the functions. Do NOT fork a second copy.
//
// parseScopeFromBrief(text) -> string[] | null
//   Finds the brief's `SCOPE: You may create or modify ONLY these paths: <a>, <b>.` line
//   (the exact line evals/impl-eval-generator.js renderPrompt emits), splits the list on
//   commas, trims each entry, drops empties. `null` when no such line exists (no scope
//   declared → no check).
//
// stagedPaths(repoDir) -> string[]
//   `git diff --cached --name-only -z --no-renames` in repoDir, NUL-split. GIT_DIR /
//   GIT_WORK_TREE / GIT_INDEX_FILE are stripped from the child env so an ambient override
//   can never redirect the diff. A rename reports its OLD and NEW path separately
//   (--no-renames), so both must be in scope or the round rejects. Throws when git fails
//   or the output is not NUL-terminated: callers fail CLOSED (a scope check that cannot
//   verify is a refusal, never a pass).
//
// outsideScope(paths, allowed) -> string[]
//   Paths not in `allowed`, exact match after normalizing a leading `./`; order preserved.
//
// CLI: node scripts/lib/write-scope.js check --repo <dir> (--brief <file> | --paths a,b)
//   Prints one JSON line {"scope": string[]|null, "outside": string[]}.
//   exit 0 = clean (no scope declared → outside is always []; otherwise every staged path
//           is in scope);  exit 1 = staged paths outside the declared scope;
//   exit 2 = usage error or the check could not run (git failure) — fail closed.
//      node scripts/lib/write-scope.js scope --brief <file>
//   Prints the parsed scope as a comma-separated line (empty line = no scope declared).
//   The dispatch rail derives the allowlist from the brief with this subcommand; exit 2 on
//   a usage error, never on "no SCOPE line" (that is a legitimate no-scope answer).

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const SCOPE_LINE_RE = /^SCOPE: You may create or modify ONLY these paths: (.+?)\.?\s*$/m;

function parseScopeFromBrief(text) {
  const m = SCOPE_LINE_RE.exec(String(text ?? ''));
  if (!m) return null;
  const paths = m[1].split(',').map((p) => p.trim()).filter(Boolean);
  return paths.length > 0 ? paths : null;
}

function gitEnv() {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  return env;
}

function stagedPaths(repoDir, gitDir = null) {
  const pinned = gitDir ? [`--git-dir=${gitDir}`, `--work-tree=${repoDir}`, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] : [];
  const r = spawnSync('git', [...pinned, '-C', repoDir, 'diff', '--cached', '--name-only', '-z', '--no-renames'], {
    encoding: 'buffer',
    env: gitEnv(),
    timeout: 30000,
  });
  if (r.error) throw new Error(`write-scope: git failed: ${r.error.message}`);
  if (r.status !== 0) {
    throw new Error(`write-scope: git diff --cached failed (rc=${r.status}): ${String(r.stderr || '').trim().slice(0, 200)}`);
  }
  const raw = Buffer.isBuffer(r.stdout) ? r.stdout.toString('utf8') : String(r.stdout || '');
  if (raw.length > 0 && !raw.endsWith('\0')) {
    throw new Error('write-scope: git diff output was not NUL-terminated');
  }
  return raw.split('\0').filter(Boolean);
}

function normalize(p) {
  return String(p).replace(/^\.\//, '');
}

function outsideScope(paths, allowed) {
  const allow = new Set((allowed || []).map(normalize));
  return (paths || []).map(normalize).filter((p) => !allow.has(p));
}

function usageExit() {
  process.stderr.write('usage: write-scope.js check --repo <dir> (--brief <file> | --paths a,b)\n'
    + '       write-scope.js scope --brief <file>\n');
  process.exit(2);
}

function parseArgs(argv, { needRepo }) {
  let repo = null;
  let brief = null;
  let pathsCsv = null;
  let gitDir = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && i + 1 < argv.length) { repo = argv[++i]; }
    else if (argv[i] === '--brief' && i + 1 < argv.length) { brief = argv[++i]; }
    else if (argv[i] === '--paths' && i + 1 < argv.length) { pathsCsv = argv[++i]; }
    else if (argv[i] === '--git-dir' && i + 1 < argv.length) { gitDir = argv[++i]; }
    else { usageExit(); }
  }
  if (needRepo && !repo) usageExit();
  if ((brief != null) === (pathsCsv != null)) usageExit(); // exactly one source
  return { repo, brief, pathsCsv, gitDir };
}

// check's scope source: a brief file parsed with parseScopeFromBrief, or a raw comma list
// (--paths) parsed as an allowlist directly. Exactly one of the two must be given.
function scopeFromCheck({ brief, pathsCsv }) {
  if (brief != null) return parseScopeFromBrief(fs.readFileSync(brief, 'utf8'));
  const paths = pathsCsv.split(',').map((p) => p.trim()).filter(Boolean);
  return paths.length > 0 ? paths : null;
}

function check() {
  const { repo, brief, pathsCsv, gitDir } = parseArgs(process.argv.slice(3), { needRepo: true });
  let scope;
  let paths;
  try {
    scope = scopeFromCheck({ brief, pathsCsv });
    paths = stagedPaths(repo, gitDir);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  const outside = scope === null ? [] : outsideScope(paths, scope);
  process.stdout.write(`${JSON.stringify({ scope, outside })}\n`);
  process.exit(outside.length > 0 ? 1 : 0);
}

// scope's source is brief TEXT (the SCOPE line lives in the brief, not in a path list).
function parseScopeArgs(argv) {
  let brief = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--brief' && i + 1 < argv.length) { brief = argv[++i]; }
    else { usageExit(); }
  }
  if (brief == null) usageExit();
  return brief;
}

function scope() {
  const brief = parseScopeArgs(process.argv.slice(3));
  let parsed;
  try {
    parsed = parseScopeFromBrief(fs.readFileSync(brief, 'utf8'));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  process.stdout.write(parsed === null ? '' : `${parsed.join(',')}\n`);
}

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'check') check();
  else if (cmd === 'scope') scope();
  else usageExit();
}

module.exports = { parseScopeFromBrief, stagedPaths, outsideScope };
