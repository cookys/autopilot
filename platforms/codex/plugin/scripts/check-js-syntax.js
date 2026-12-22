#!/usr/bin/env node
/**
 * check-js-syntax.js — syntax-check every tracked .js/.cjs/.mjs file in the repo.
 *
 * Incident this closes (CHANGELOG v2.34.41): a block comment containing the comment-close
 * sequence (asterisk-slash) inside it early-terminated the comment and left
 * scripts/dispatch-plan-review.js and its
 * committed Codex mirror syntactically INVALID. The commit described itself as
 * "comment-only" and carried QC-Verdict: PASS from two review seats — nothing in the
 * repo actually parsed the JS. This does.
 *
 * File set: `git ls-files -z '*.js' '*.cjs' '*.mjs'` — the TRACKED set, not a filesystem
 * walk (which would pick up node_modules/, build output, scratch files). As of the last
 * sweep the repo has 0 tracked .mjs files; both extensions are still swept in case one
 * is added later.
 *
 * Parsing strategy: spawning `node --check` per file costs one Node process per file
 * (4000+ files, >90s). Most files are CommonJS-compatible, so they are parsed IN THIS
 * PROCESS with `vm.compileFunction(source, ['exports','require','module','__filename',
 * '__dirname'], { filename })`, which parses the file as a real CommonJS function body
 * (not a text wrapper handed to `vm.Script`, so a body that closes the wrapper early
 * such as `}); (function(){` still fails). A leading `#!` line is stripped but its
 * newline is kept so reported line numbers do not shift. The nearest `package.json`
 * (walking up from the file's directory, cached per directory) decides module type:
 * `.cjs`, and `.js` whose nearest package.json does not declare `"type": "module"`,
 * are parsed in-process first. `.mjs`, `"type":"module"` `.js`, and files whose nearest
 * package.json cannot be parsed always use `node --check`.
 *
 * Why a failed in-process parse still goes to `node --check`: `vm.compileFunction`
 * only proves CommonJS-function-body syntax. A `.js` with no explicit module type may
 * legally be ESM (Node >= 22 syntax detection accepts `import` and top-level `await`),
 * and `node --check` resolves module type exactly as Node itself would if the file were
 * loaded. So a compileFunction failure is not proof of a syntax error — it is delegated
 * to `node --check`, whose pass/fail verdict and stderr message are authoritative.
 * Verified against this repo's real package.json layout (no root package.json; three
 * subtrees — .opencode/plugin-package/, platforms/opencode/plugin/, website/ — declare
 * "type":"module"; everything else is unmarked/CommonJS with syntax-detection fallback)
 * plus a scratch reproduction: a .js with `import` syntax and no package.json passes
 * (detected as ESM); the same file under an explicit "type":"commonjs" package.json
 * fails with Node's real "Cannot use import statement outside a module" error.
 *
 * Exclusion list: EXCLUDED_PREFIXES below. Must be an explicit, narrow, documented path
 * prefix list — never a silent skip, never a wildcard. The script FAILS CLOSED (exit 2)
 * if a listed prefix does not match any tracked file, so a stale exclusion can never
 * silently cover nothing. Currently empty: the full tracked-JS sweep is clean.
 *
 * Exit contract:
 *   0 — every checked file parses; prints a count plus how many files needed a separate
 *       `node --check` process.
 *   1 — one or more files fail to parse; every failing file is named with Node's actual
 *       stderr message (not just the first).
 *   2 — usage/precondition error (git unavailable, not a git repo, a listed exclusion
 *       prefix matches nothing).
 */
'use strict';

const { execFileSync, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');

const REPO_ROOT = path.resolve(__dirname, '..');

// Explicit, narrow, documented exclusions only — see header. Empty: nothing needs it.
const EXCLUDED_PREFIXES = [];

function usage() {
  console.log('Usage: node scripts/check-js-syntax.js');
  console.log('  Syntax-check every git-tracked .js/.cjs/.mjs file (in-process parse, `node --check` fallback).');
  console.log('  Exit 0 = all parse, 1 = one or more fail (all named), 2 = usage/precondition error.');
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  usage();
  process.exit(0);
}

function listTrackedFiles() {
  let out;
  try {
    out = execFileSync(
      'git',
      ['ls-files', '-z', '--', '*.js', '*.cjs', '*.mjs'],
      { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
  } catch (err) {
    console.error(`check-js-syntax: git ls-files failed: ${err.message}`);
    process.exit(2);
  }
  // A file deleted in the working tree but not yet staged (e.g. a lane that removes a
  // hook on a read-only-index sandbox) cannot be parsed: `node --check` on a missing
  // file is MODULE_NOT_FOUND noise, not a syntax error. Skip absent files; the
  // deletion lands with the commit that stages it.
  return out.split('\0').filter(Boolean).filter((f) => fs.existsSync(path.join(REPO_ROOT, f)));
}

function checkExclusions(files) {
  for (const prefix of EXCLUDED_PREFIXES) {
    const matches = files.some((f) => f === prefix || f.startsWith(prefix));
    if (!matches) {
      console.error(
        `check-js-syntax: exclusion prefix "${prefix}" matches no tracked file — stale exclusion, refusing to run (fail-closed)`
      );
      process.exit(2);
    }
  }
}

function isExcluded(f) {
  return EXCLUDED_PREFIXES.some((prefix) => f === prefix || f.startsWith(prefix));
}

// Nearest package.json resolution, cached per directory so each directory is walked
// once. Values: 'module' | 'commonjs' | 'invalid' (unparseable package.json).
const packageTypeCache = new Map();

function readPackageType(pkgPath) {
  let raw;
  try {
    raw = fs.readFileSync(pkgPath, 'utf8');
  } catch (_err) {
    return 'invalid';
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_err) {
    return 'invalid';
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'invalid';
  }
  return parsed.type === 'module' ? 'module' : 'commonjs';
}

function nearestPackageType(startDir) {
  const trail = [];
  let dir = startDir;
  for (;;) {
    const cached = packageTypeCache.get(dir);
    if (cached !== undefined) {
      for (const d of trail) packageTypeCache.set(d, cached);
      return cached;
    }
    trail.push(dir);
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const type = readPackageType(pkgPath);
      for (const d of trail) packageTypeCache.set(d, type);
      return type;
    }
    if (dir === REPO_ROOT) {
      for (const d of trail) packageTypeCache.set(d, 'commonjs');
      return 'commonjs';
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      for (const d of trail) packageTypeCache.set(d, 'commonjs');
      return 'commonjs';
    }
    dir = parent;
  }
}

function needsNodeCheck(relPath) {
  if (relPath.endsWith('.mjs')) return true;
  const abs = path.join(REPO_ROOT, relPath);
  const type = nearestPackageType(path.dirname(abs));
  if (type === 'invalid') return true;
  if (relPath.endsWith('.cjs')) return false;
  return type === 'module';
}

function parsesInProcess(relPath) {
  const abs = path.join(REPO_ROOT, relPath);
  let source;
  try {
    source = fs.readFileSync(abs, 'utf8');
  } catch (_err) {
    return false;
  }
  if (source.startsWith('#!')) {
    source = source.replace(/^#![^\r\n\u2028\u2029]*/, '');
  }
  try {
    vm.compileFunction(
      source,
      ['exports', 'require', 'module', '__filename', '__dirname'],
      { filename: abs }
    );
    return true;
  } catch (_err) {
    return false;
  }
}

let spawnedChecks = 0;

function checkOne(relPath, cb) {
  const abs = path.join(REPO_ROOT, relPath);
  spawnedChecks++;
  execFile(process.execPath, ['--check', abs], { cwd: REPO_ROOT }, (err, _stdout, stderr) => {
    if (err) {
      cb({ file: relPath, message: (stderr || err.message || '').trim() });
    } else {
      cb(null);
    }
  });
}

function runPool(files, concurrency, cb) {
  const failures = [];
  let idx = 0;
  let active = 0;
  let settled = false;

  function maybeFinish() {
    if (settled) return;
    if (idx >= files.length && active === 0) {
      settled = true;
      cb(failures);
    }
  }

  function pump() {
    while (active < concurrency && idx < files.length) {
      const f = files[idx++];
      active++;
      checkOne(f, (failure) => {
        active--;
        if (failure) failures.push(failure);
        if (idx < files.length) pump();
        else maybeFinish();
      });
    }
    maybeFinish();
  }

  pump();
}

function main() {
  const allFiles = listTrackedFiles();
  if (allFiles.length === 0) {
    console.error('check-js-syntax: git ls-files returned zero tracked .js/.cjs/.mjs files — precondition failure, refusing to report a false-green pass');
    process.exit(2);
  }

  checkExclusions(allFiles);

  const files = allFiles.filter((f) => !isExcluded(f));

  const concurrency = Math.max(1, Math.min(8, os.cpus().length));
  const start = Date.now();

  const nodeCheckFiles = [];
  for (const f of files) {
    if (needsNodeCheck(f)) {
      nodeCheckFiles.push(f);
    } else if (!parsesInProcess(f)) {
      // In-process parse only proves CommonJS syntax; delegate the verdict and error
      // message to `node --check` (which resolves module type the way Node itself does).
      nodeCheckFiles.push(f);
    }
  }

  runPool(nodeCheckFiles, concurrency, (failures) => {
    const elapsedMs = Date.now() - start;
    if (failures.length > 0) {
      console.error(`check-js-syntax: ${failures.length} of ${files.length} tracked file(s) FAILED to parse:\n`);
      for (const f of failures) {
        console.error(`✗ ${f.file}`);
        console.error(f.message.split('\n').map((l) => `    ${l}`).join('\n'));
        console.error('');
      }
      process.exit(1);
    }
    console.log(`✓ check-js-syntax: ${files.length} tracked .js/.cjs/.mjs file(s) parse cleanly (${elapsedMs}ms)（${spawnedChecks} 個另開行程）`);
    process.exit(0);
  });
}

main();
