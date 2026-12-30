'use strict';

// showcase-publish.js — after a land-branch merge, republish the top-level
// showcase/ folders the merge touched, through the plugin-embedded publisher
// (bin/showcase-publish, or SHOWCASE_PUBLISH_BIN), a thin wrapper over the
// embedded standalone publisher in bin/portal-standalone/; this module only owns
// detection, publisher resolution, invocation, and verbatim error capture.
// A missing publisher or a failed publish never throws and never blocks the
// land: the caller reports the result object and keeps its own exit code.
// Built-ins only. Pure logic is exported for tests; `run`/`git` are injection
// points so tests never call a real publisher.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

// Full text, verbatim (no line cap, no rewriting); only trailing newlines
// are dropped so the [showcase] task comment carries the publisher's whole
// error, not just its tail.
function fullText(text) {
  return String(text || '').replace(/\n+$/, '');
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// Resolution order: SHOWCASE_PUBLISH_BIN > <package root>/bin/showcase-publish
// > <repo>/bin/showcase-publish. An explicitly set but unusable env var is a
// hard miss (its error is the one reported), never a silent fall-through.
function resolvePublisherBin({ env = process.env, packageRoot = PACKAGE_ROOT, repo } = {}) {
  const fromEnv = env && env.SHOWCASE_PUBLISH_BIN;
  if (fromEnv) {
    if (isExecutable(fromEnv)) return { ok: true, bin: fromEnv };
    return { ok: false, detail: `SHOWCASE_PUBLISH_BIN is not an executable file: ${fromEnv}` };
  }
  const candidates = [];
  if (packageRoot) candidates.push(path.join(packageRoot, 'bin', 'showcase-publish'));
  if (repo) candidates.push(path.join(repo, 'bin', 'showcase-publish'));
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return { ok: true, bin: candidate };
  }
  return {
    ok: false,
    detail: `showcase publisher not found or not executable (tried: ${candidates.join(', ') || '(none)'})`,
  };
}

function hasShowcaseJson(repo, dir) {
  try {
    return fs.statSync(path.join(repo, dir, 'SHOWCASE.json')).isFile();
  } catch {
    return false;
  }
}

// Changed files (repo-relative) -> showcase display folders to republish,
// deduplicated, in first-seen order. A file directly under showcase/ (or a
// file under a subfolder without its own SHOWCASE.json) republishes the
// showcase/ root; a subfolder with SHOWCASE.json republishes itself.
function affectedShowcaseDirs(changedFiles, { repo = process.cwd(), hasShowcaseJson: hasJson = hasShowcaseJson } = {}) {
  const dirs = [];
  for (const file of Array.isArray(changedFiles) ? changedFiles : []) {
    if (typeof file !== 'string') continue;
    const parts = file.split('/').filter(Boolean);
    if (parts[0] !== 'showcase') continue;
    let dir = 'showcase';
    if (parts.length >= 3 && parts[1] && hasJson(repo, `showcase/${parts[1]}`)) {
      dir = `showcase/${parts[1]}`;
    }
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

function defaultGit(repo) {
  return (args) => spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

// What the merge itself introduced: first parent -> merge commit. Comparing
// the two parents instead would blame this merge for showcase/ edits the
// target branch made on its own. -z gives raw NUL-separated paths, so
// non-ASCII names are not quoted/escaped by git and survive unparsed.
function changedFilesForMerge({ repo, mergeSha, git } = {}) {
  if (!repo || !mergeSha) return [];
  try {
    const runGit = git || defaultGit(repo);
    const listed = runGit(['diff', '--name-only', '-z', `${mergeSha}^1`, mergeSha]);
    if (!listed || listed.status !== 0) return [];
    return String(listed.stdout || '').split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

function defaultRun(argv, opts) {
  return spawnSync(argv[0], argv.slice(1), {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000,
    cwd: opts && opts.cwd, env: opts && opts.env,
  });
}

// The fixed URL the publisher prints, when present: first /open/<32 hex> token.
function extractUrl(text) {
  const match = /\/open\/[0-9a-fA-F]{32}/.exec(String(text || ''));
  return match ? match[0] : null;
}

function publisherEnv(env) {
  const base = { ...(env || process.env) };
  // PORTAL_URL / PORTAL_INTAKE_ADDRESS pass through verbatim when set; when
  // unset they stay unset so the publisher reads client.toml itself.
  return base;
}

// Never throws. Returns one of:
//   { status: 'skipped' }                                   — no showcase/ change
//   { status: 'publisher_missing', detail }                 — no usable publisher
//   { status: 'failed', detail, dirs }                      — publisher ran, non-zero/error
//   { status: 'published', dirs, urls?, url? }              — every affected dir published
function publishShowcase({ repo, mergeSha, run = defaultRun, git, env = process.env, changedFiles, packageRoot } = {}) {
  try {
    const files = Array.isArray(changedFiles)
      ? changedFiles
      : changedFilesForMerge({ repo, mergeSha, git });
    const dirs = affectedShowcaseDirs(files, { repo });
    if (dirs.length === 0) return { status: 'skipped' };
    const resolved = resolvePublisherBin({ env, packageRoot, repo });
    if (!resolved.ok) return { status: 'publisher_missing', detail: resolved.detail };
    const urls = [];
    for (const dir of dirs) {
      const target = path.join(repo, dir);
      let result;
      try {
        result = run([resolved.bin, target], { cwd: repo, env: publisherEnv(env) });
      } catch (error) {
        return { status: 'failed', detail: String(error && error.message ? error.message : error), dirs };
      }
      if (!result || result.error) {
        return { status: 'failed', detail: String((result && result.error && result.error.message) || 'publisher failed to start'), dirs };
      }
      const status = result.status === null ? 1 : result.status;
      if (status !== 0) {
        const detail = [fullText(result.stdout), fullText(result.stderr)].filter(Boolean).join('\n') || `showcase-publish exited ${status}`;
        return { status: 'failed', detail, dirs };
      }
      const url = extractUrl(`${result.stdout || ''}\n${result.stderr || ''}`);
      if (url) urls.push(url);
    }
    const out = { status: 'published', dirs };
    if (urls.length) {
      out.urls = urls;
      out.url = urls[0];
    }
    return out;
  } catch (error) {
    return { status: 'failed', detail: String(error && error.message ? error.message : error) };
  }
}

module.exports = {
  fullText,
  resolvePublisherBin,
  affectedShowcaseDirs,
  changedFilesForMerge,
  publishShowcase,
};
