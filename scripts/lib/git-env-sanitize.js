'use strict';
// scripts/lib/git-env-sanitize.js — node mirror of lib/git-env-sanitize.sh: clear the
// git environment variables that change which repository git answers for, from
// process.env, before any argument is processed and before any git call. Node entry
// points call gitEnvSanitize() at their top, guarded by `require.main === module`, so a
// module required by another program never touches the importer's environment.
// Fleet-Task 01MAHPMW90WMMF1HA1F2N3W4RA.
//
// Why: git lets environment variables override repository discovery. A process started
// from inside a linked worktree by a git hook, a `!` alias or `git rebase --exec`
// inherits GIT_DIR pointing at the LAUNCHING repo; GIT_WORK_TREE and friends do the
// same from any caller. With those set, every git call in the entry answers the wrong
// repo: a dispatch whose cwd is the public repo is allowed for a restricted engine by
// the classification gate (which reads cwd), while the actual git content comes from the
// PRIVATE repo the caller's environment pointed at. The repo-selecting GIT_* set is
// therefore dropped wholesale, once, at the very top of the entry; everything the entry
// sets itself is set after this point and survives. The function is idempotent.
//
// The variable list is git's own answer to "which env vars are local to this process"
// (`git rev-parse --local-env-vars`, which on current git includes GIT_CONFIG,
// GIT_CONFIG_PARAMETERS and GIT_CONFIG_COUNT). If that command fails, the same
// hardcoded fallback list as the shell version is used — git's own list omits
// GIT_NAMESPACE and GIT_CEILING_DIRECTORIES, so the fallback names them explicitly.
// The KEY_N/VALUE_N sisters of GIT_CONFIG_COUNT are not in the list and not cleared:
// git ignores them unless GIT_CONFIG_COUNT is > 0, so leftovers are inert.

const { spawnSync } = require('child_process');

// Same fallback list as git-env-sanitize.sh's git_env_sanitize.
const GIT_ENV_FALLBACK_VARS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CEILING_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
]);

let cachedNames = null;

// gitLocalEnvVarNames() — the repo-selecting variable names, from git itself, falling
// back to the shared list when git cannot answer. Computed once per process (the list
// is repo- and invocation-independent for a given git binary).
function gitLocalEnvVarNames() {
  if (cachedNames) return cachedNames;
  let names = [];
  try {
    const res = spawnSync('git', ['rev-parse', '--local-env-vars'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.status === 0 && res.stdout) {
      names = String(res.stdout).split(/\s+/).filter(Boolean);
    }
  } catch (_e) {
    names = [];
  }
  if (!names.length) names = [...GIT_ENV_FALLBACK_VARS];
  cachedNames = names;
  return names;
}

// gitEnvSanitize() — delete every repo-selecting git variable from process.env.
// Idempotent: deleting an absent key is a no-op, so calling it again (a re-executing
// child, a second entry in one process) is safe. Returns process.env for convenience.
function gitEnvSanitize() {
  for (const name of gitLocalEnvVarNames()) {
    delete process.env[name];
  }
  return process.env;
}

module.exports = { gitEnvSanitize, gitLocalEnvVarNames, GIT_ENV_FALLBACK_VARS };
