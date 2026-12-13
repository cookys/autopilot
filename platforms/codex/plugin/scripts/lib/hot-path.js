'use strict';

/**
 * hot-path.js — hot-path judgement for the intake pipeline (Fleet-Task 01M9QPJQM1JGF05B7GGF2VV2PF).
 *
 * A branch is "hot" when its base...tip change touches a file matching a glob in the repo's
 * `.autopilot/hot-paths.json`. A hot branch still gets review and gates, but is NEVER auto-merged
 * by ticket-run.sh: it waits for the next train batch (typed wait `train:<repo>` on the ticket).
 *
 * Config source (read from the --base ref of the --repo-root clone, NOT the working tree):
 *   git show <base>:.autopilot/hot-paths.json
 *   {"globs": ["hub/**", "courier/**", "cli/**"]}
 * The judgement runs after ticket-run checked the branch out, so a working-tree read would
 * let the branch edit or delete its own policy. Reading from <base> keeps the policy the
 * branch was cut against: a branch that empties `globs` or deletes the file still judges
 * against the base's list.
 * - The path missing on <base> (git says "does not exist"), or a `globs` that is
 *   missing/empty/not a list, means NOT hot: every changed file is compared against nothing.
 *   Fail-open on config presence is deliberate — the config lists which paths are hot, an
 *   absent list is the absence of hot paths, not an error.
 * - Invalid JSON, or a `globs` that is not an array of strings, is a hard error (exit 3): a
 *   malformed list must not silently downgrade a hot branch to mergeable. Any other git
 *   failure reading the config (bad ref, unreadable object) is also exit 3 — fail closed.
 *
 * Glob semantics (same shape as scripts/evidence-pack.js globToRegex and check-repair-scope.js
 * globMatch): `*` matches any run within one path segment, `**` matches across segments, `?` is
 * one character. A bare pattern also matches everything under it, so "hub" covers "hub/x" and
 * "hub/**" covers "hub/x/y" alike.
 *
 * CLI (consumed by ticket-run.sh; stdout is one JSON object, everything else goes to stderr):
 *   node scripts/lib/hot-path.js --repo-root <clone> --base <sha|ref> --head <sha|ref>
 *     reads .autopilot/hot-paths.json from <base> (git show), lists the base...head changed
 *     files (git diff --name-only <base>...<head>), and prints
 *     {"hot":bool,"matched":[...],"files":[...],"config":<path>|null,"reason":<string>}.
 *   Exit 0 = judged (hot true or false); 2 = usage; 3 = config invalid / git failed.
 *
 * Node >= 20.10, built-ins only. Mirrored to platforms/codex/plugin/scripts/lib/hot-path.js.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const CONFIG_REL = path.join('.autopilot', 'hot-paths.json');

// ---- glob (evidence-pack.js shape: * one segment, ** across segments, ? one char) ----
function globToRegex(glob) {
  let re = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i += 1;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('\\.^$+()[]{}|'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re, 's');
}

// A file matches a glob when the glob matches it exactly, or the glob is a plain (wildcard-free)
// prefix directory of it: "hub" covers "hub/x", "hub/**" covers "hub/x/y" (the ** form matches
// on its own). Same bare-directory rule as check-repair-scope.js globMatch.
function fileMatchesGlob(file, glob) {
  const g = glob.replace(/\/+$/, '');
  if (g === '') return false;
  const re = globToRegex(g);
  if (re.test(file)) return true;
  if (/[*?]/.test(g)) return false;
  return file.startsWith(g + '/');
}

function matchFiles(files, globs) {
  const matched = [];
  for (const f of files) {
    if (globs.some((g) => fileMatchesGlob(f, g))) matched.push(f);
  }
  return matched;
}

// ---- config ----
// Parse and validate one config document. Shared by the working-tree loader (unit tests)
// and the base-ref loader (the CLI). Returns {globs, error}; error is null when valid or when
// `globs` is missing/empty (absence of hot paths is not an error).
function parseConfig(raw, configPath) {
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (e) {
    return { globs: [], configPath, error: 'config invalid JSON: ' + e.message };
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return { globs: [], configPath, error: 'config must be a JSON object' };
  }
  const globs = doc.globs;
  if (globs === undefined || globs === null) return { globs: [], configPath, error: null };
  if (!Array.isArray(globs)) {
    return { globs: [], configPath, error: 'config globs must be an array of strings' };
  }
  for (const g of globs) {
    if (typeof g !== 'string' || g.trim() === '') {
      return { globs: [], configPath, error: 'config globs must be an array of strings' };
    }
  }
  return { globs: globs.map((g) => g.trim()), configPath, error: null };
}

// Reads the config from the working tree (unit-test helper; the CLI uses loadConfigAtRef).
// Returns {globs, configPath, error}. error is null when the file is absent (globs []) or valid.
function loadConfig(repoRoot) {
  const configPath = path.join(repoRoot, CONFIG_REL);
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { globs: [], configPath: null, error: null };
    return { globs: [], configPath, error: 'config unreadable: ' + (e.code || e.message) };
  }
  return parseConfig(raw, configPath);
}

// ---- git ----
// Every git call carries a timeout and a cleaned env (the caller's GIT_DIR and friends must not
// leak in — same rule as scripts/lib/new-mechanism-gate.js).
const GIT_REPO_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS'];

function git(root, args, timeoutMs) {
  const env = { ...process.env };
  for (const k of GIT_REPO_ENV) delete env[k];
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env,
  });
}

function listChangedFiles(root, base, head, timeoutMs) {
  // Three-dot: only what the branch side changed, never the reverse of base-only commits.
  // --no-renames: a rename lists both its old and its new path, so moving a file out of a hot
  // path still counts as touching it. -z with quotePath off: non-ASCII or special names come back
  // raw, not C-quoted, so globs see the real path.
  const out = git(root, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', '-z',
    `${base}...${head}`], timeoutMs);
  return out.split('\0').filter(Boolean);
}

// Reads the config from a git ref instead of the working tree: `git show <ref>:<CONFIG_REL>`.
// The judgement must not read the branch's own checkout — the branch could edit or delete the
// config to downgrade itself to non-hot. Path absent on <ref> (git reports "does not exist")
// is treated as ENOENT: globs [], no error. Any other git failure (bad ref, unreadable object)
// propagates as an error — fail closed, the caller turns it into exit 3.
// Returns {globs, configPath, error}; configPath is the working-tree path of the config file
// for reporting, regardless of where the content came from.
function loadConfigAtRef(root, ref, timeoutMs) {
  const configPath = path.join(root, CONFIG_REL);
  let raw;
  // Existence by exit code, not by git's (locale- and worktree-dependent) stderr wording:
  // the ref must resolve; a config absent from that tree is "no hot paths", like ENOENT.
  try {
    git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], timeoutMs);
  } catch (e) {
    return { globs: [], configPath, error: 'config unreadable from ref: base ref does not resolve: ' + ref };
  }
  // ls-tree: empty output means the path is absent from that tree; any thrown git
  // failure (timeout, spawn error) is an error, never "no hot paths".
  let listed;
  try {
    listed = git(root, ['ls-tree', '--name-only', ref, '--', CONFIG_REL], timeoutMs);
  } catch (e) {
    return { globs: [], configPath, error: 'config unreadable from ref: ' + String(e.stderr || e.message || '').trim().slice(0, 200) };
  }
  if (!String(listed).trim()) return { globs: [], configPath: null, error: null };
  try {
    raw = git(root, ['show', `${ref}:${CONFIG_REL}`], timeoutMs);
  } catch (e) {
    const msg = String(e.stderr || e.message || '');
    return { globs: [], configPath, error: 'config unreadable from ref: ' + msg.trim().slice(0, 200) };
  }
  return parseConfig(raw, configPath);
}

// ---- judgement ----
// Pure core (no git, no fs): files + globs -> {hot, matched}.
function judge(files, globs) {
  const matched = matchFiles(files, globs);
  return { hot: matched.length > 0, matched };
}

function main(argv) {
  let repoRoot = '';
  let base = '';
  let head = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--repo-root' && i + 1 < argv.length) { repoRoot = argv[i + 1]; i += 1; }
    else if (argv[i] === '--base' && i + 1 < argv.length) { base = argv[i + 1]; i += 1; }
    else if (argv[i] === '--head' && i + 1 < argv.length) { head = argv[i + 1]; i += 1; }
    else {
      process.stderr.write('usage: node hot-path.js --repo-root <clone> --base <sha|ref> --head <sha|ref>\n');
      return 2;
    }
  }
  if (!repoRoot || !base || !head) {
    process.stderr.write('usage: node hot-path.js --repo-root <clone> --base <sha|ref> --head <sha|ref>\n');
    return 2;
  }
  if (!fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
    process.stderr.write(`hot-path: repo-root not a directory: ${repoRoot}\n`);
    return 2;
  }

  // Config is read from <base>, never the working tree: ticket-run checks the branch out
  // before this runs, and the branch must not be able to edit or delete its own policy.
  const cfg = loadConfigAtRef(repoRoot, base, 120000);
  if (cfg.error) {
    process.stderr.write(`hot-path: ${cfg.configPath}: ${cfg.error}\n`);
    return 3;
  }

  let files;
  try {
    files = listChangedFiles(repoRoot, base, head, 120000);
  } catch (e) {
    process.stderr.write(`hot-path: git diff failed: ${(e.stderr || e.message || '').toString().slice(0, 200)}\n`);
    return 3;
  }

  const { hot, matched } = judge(files, cfg.globs);
  const reason = hot
    ? `matched ${matched.length} hot path(s): ${matched.join(', ')}`
    : (cfg.globs.length === 0
      ? (cfg.configPath ? `no globs in ${cfg.configPath}` : 'no hot-paths config; all paths non-hot')
      : 'no changed file matched the hot-path globs');
  process.stdout.write(JSON.stringify({ hot, matched, files, config: cfg.configPath, reason }) + '\n');
  return 0;
}

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    process.stderr.write(`hot-path: ${(e && e.message) || e}\n`);
    process.exit(3);
  }
}

module.exports = { globToRegex, fileMatchesGlob, matchFiles, parseConfig, loadConfig, loadConfigAtRef, listChangedFiles, judge, main, CONFIG_REL };