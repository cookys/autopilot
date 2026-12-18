#!/usr/bin/env node
'use strict';

// write-scope.js — the write-scope contract for dispatch-hetero (fleet 01M9K4GCFZ8PE8NF98R6KK0WZ2).
//
// A worker may create or modify ONLY the paths its brief declares. This module is the ONE
// derivation of that check: dispatch-hetero.sh runs the CLI below before its wrapper commit;
// JS callers require the functions. Do NOT fork a second copy.
//
// parseScopeFromBrief(text) -> string[] | null
//   Finds the brief's declared-path line and splits it into an allowlist, or null when no
//   scope is declared (no scope → no check). Two wordings are accepted, both line-initial:
//     1. canonical (evals/impl-eval-generator.js renderPrompt):
//          SCOPE: You may create or modify ONLY these paths: <a>, <b>.
//     2. bare planner style (fleet 01MA4CKV1SKE1M9S2FGT6AP5FG):
//          Scope: <a>, <b>
//   The list is split on commas, each entry trimmed, empties dropped. A bare `Scope:` line
//   whose text is not path-shaped (prose sentence — commas but entries with spaces or
//   sentence punctuation) reads as null: a plan's Scope paragraph is never an allowlist.
//   When a brief carries BOTH wordings the canonical SCOPE line wins.
//
// stagedPaths(repoDir, [gitDir]) -> string[]
//   `git diff --cached --name-only -z --no-renames` in repoDir, NUL-split. GIT_DIR /
//   GIT_WORK_TREE / GIT_INDEX_FILE are stripped from the child env so an ambient override
//   can never redirect the diff. A rename reports its OLD and NEW path separately
//   (--no-renames), so both must be in scope or the round rejects. Throws when git fails
//   or the output is not NUL-terminated: callers fail CLOSED (a scope check that cannot
//   verify is a refusal, never a pass).
//
// diffPaths(repoDir, base, head, [gitDir]) -> string[]
//   Same contract, committed range instead of the index: `git diff --name-only -z
//   --no-renames base..head`. Fleet 01MA4CKV1SKE1M9S2FGT6AP5FG: the implementer's own
//   commit (HEAD moved, wrapper never staged it) is checked over the full base..HEAD range.
//
// outsideScope(paths, allowed) -> string[]
//   Paths not in `allowed`, exact match after normalizing a leading `./`; order preserved.
//
// CLI: node scripts/lib/write-scope.js check --repo <dir> [--git-dir <file>]
//        (--brief <file> | --paths a,b) [--base <sha> --head <sha>]
//   Prints one JSON line {"scope": string[]|null, "outside": string[]}.
//   exit 0 = clean (no scope declared → outside is always []; otherwise every checked path
//           is in scope);  exit 1 = checked paths outside the declared scope;
//   exit 2 = usage error or the check could not run (git failure) — fail closed.
//   --base and --head (both or neither) switch the check from the staged index to the
//   committed base..head range.
//      node scripts/lib/write-scope.js scope --brief <file>
//   Prints the parsed scope as a comma-separated line (empty line = no scope declared).
//   The dispatch rail derives the allowlist from the brief with this subcommand; exit 2 on
//   a usage error, never on "no scope line" (that is a legitimate no-scope answer).

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

// Canonical wording (renderPrompt): SCOPE: You may create or modify ONLY these paths: a, b.
const SCOPE_LINE_RE = /^SCOPE: You may create or modify ONLY these paths: (.+?)\.?\s*$/m;
// Bare planner wording: Scope: a, b
const SCOPE_BARE_RE = /^Scope:\s*(.+?)\.?\s*$/m;
// A bare-Scope entry must be path-shaped: no whitespace, no sentence punctuation. A prose
// sentence ("Scope: run manifests, the child launch, and one renderer.") must read as
// no-scope, never as a set of mangled allowlist entries.
const PATH_TOKEN_RE = /^[^\s,;:()[\]{}<>"'`|*?]+$/;

function splitScopeList(raw) {
  const paths = String(raw).split(',').map((p) => p.trim()).filter(Boolean);
  return paths.length > 0 ? paths : null;
}

function parseScopeFromBrief(text) {
  const t = String(text ?? '');
  // Canonical wins when both wordings are present.
  const canonical = SCOPE_LINE_RE.exec(t);
  if (canonical) return splitScopeList(canonical[1]);
  const bare = SCOPE_BARE_RE.exec(t);
  if (!bare) return null;
  const paths = splitScopeList(bare[1]);
  if (!paths) return null;
  return paths.every((p) => PATH_TOKEN_RE.test(p)) ? paths : null;
}

function gitEnv() {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  return env;
}

function pinnedArgs(repoDir, gitDir) {
  return gitDir ? [`--git-dir=${gitDir}`, `--work-tree=${repoDir}`, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] : [];
}

function nameOnlyDiff(args, what, repoDir) {
  const r = spawnSync('git', args, { encoding: 'buffer', env: gitEnv(), timeout: 30000 });
  if (r.error) throw new Error(`write-scope: git failed: ${r.error.message}`);
  if (r.status !== 0) {
    throw new Error(`write-scope: git ${what} failed (rc=${r.status}): ${String(r.stderr || '').trim().slice(0, 200)}`);
  }
  const raw = Buffer.isBuffer(r.stdout) ? r.stdout.toString('utf8') : String(r.stdout || '');
  if (raw.length > 0 && !raw.endsWith('\0')) {
    throw new Error('write-scope: git diff output was not NUL-terminated');
  }
  return raw.split('\0').filter(Boolean);
}

function stagedPaths(repoDir, gitDir = null) {
  return nameOnlyDiff(
    ['-C', repoDir, ...pinnedArgs(repoDir, gitDir), 'diff', '--cached', '--name-only', '-z', '--no-renames'],
    'diff --cached', repoDir,
  );
}

function diffPaths(repoDir, base, head, gitDir = null) {
  if (!base || !head) throw new Error('write-scope: diffPaths needs both base and head');
  return nameOnlyDiff(
    ['-C', repoDir, ...pinnedArgs(repoDir, gitDir), 'diff', '--name-only', '-z', '--no-renames', `${base}..${head}`],
    `diff ${base}..${head}`, repoDir,
  );
}

function normalize(p) {
  return String(p).replace(/^\.\//, '');
}

function outsideScope(paths, allowed) {
  const allow = new Set((allowed || []).map(normalize));
  return (paths || []).map(normalize).filter((p) => !allow.has(p));
}

function usageExit() {
  process.stderr.write('usage: write-scope.js check --repo <dir> [--git-dir <file>] (--brief <file> | --paths a,b) [--base <sha> --head <sha>]\n'
    + '       write-scope.js scope --brief <file>\n');
  process.exit(2);
}

function parseArgs(argv, { needRepo }) {
  let repo = null;
  let brief = null;
  let pathsCsv = null;
  let gitDir = null;
  let base = null;
  let head = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && i + 1 < argv.length) { repo = argv[++i]; }
    else if (argv[i] === '--brief' && i + 1 < argv.length) { brief = argv[++i]; }
    else if (argv[i] === '--paths' && i + 1 < argv.length) { pathsCsv = argv[++i]; }
    else if (argv[i] === '--git-dir' && i + 1 < argv.length) { gitDir = argv[++i]; }
    else if (argv[i] === '--base' && i + 1 < argv.length) { base = argv[++i]; }
    else if (argv[i] === '--head' && i + 1 < argv.length) { head = argv[++i]; }
    else { usageExit(); }
  }
  if (needRepo && !repo) usageExit();
  if ((brief != null) === (pathsCsv != null)) usageExit(); // exactly one source
  if ((base == null) !== (head == null)) usageExit(); // --base/--head travel together
  return { repo, brief, pathsCsv, gitDir, base, head };
}

// check's scope source: a brief file parsed with parseScopeFromBrief, or a raw comma list
// (--paths) parsed as an allowlist directly. Exactly one of the two must be given.
function scopeFromCheck({ brief, pathsCsv }) {
  if (brief != null) return parseScopeFromBrief(fs.readFileSync(brief, 'utf8'));
  const paths = pathsCsv.split(',').map((p) => p.trim()).filter(Boolean);
  return paths.length > 0 ? paths : null;
}

function check() {
  const { repo, brief, pathsCsv, gitDir, base, head } = parseArgs(process.argv.slice(3), { needRepo: true });
  let scope;
  let paths;
  try {
    scope = scopeFromCheck({ brief, pathsCsv });
    paths = base ? diffPaths(repo, base, head, gitDir) : stagedPaths(repo, gitDir);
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

module.exports = { parseScopeFromBrief, stagedPaths, diffPaths, outsideScope };