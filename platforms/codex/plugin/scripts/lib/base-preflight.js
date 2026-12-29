#!/usr/bin/env node
'use strict';
// Pre-dispatch baseline check: run the acceptance commands at the dispatch base
// in a detached worktree before any worker starts. A red base means the
// environment is broken, not that a model failed, so dispatch-hetero.sh stops
// the dispatch (precondition_failed) instead of spending a worker round.
//
// Usage:
//   node scripts/lib/base-preflight.js --repo <git repo> --base <sha-or-ref>
//     --cmd-file <file> [--timeout <seconds>]
// --cmd-file: commands separated by one or more blank lines; within a segment
// lines are rejoined with newlines (bash -c runs them as one command), a
// trailing unescaped backslash joins the next line directly, and whole-line
// #-comments are skipped. Empty segments are skipped.
// Each command runs via `timeout <timeout> bash -c` inside a detached worktree
// of <base>, with TMPDIR=/tmp and HOME=<tmpdir>/.home. Stdout is one JSON line:
//   {"status":"base_green"|"base_red"|"preflight_error","base":"<resolved sha>",
//    "commands":[{"cmd":"...","rc":0}],"node_modules_mounted":false,"error":null}
// When the source repo has node_modules and a lockfile present on both sides
// (working tree and <base>) has identical sha256, the preflight worktree gets
// a symlink to the source node_modules (node_modules_mounted:true); otherwise
// no mount. Exit 0 base_green, 1 base_red (rc 124 timeout counts as base_red, note:"timeout"),
// 2 preflight_error (unresolvable base, worktree failure, missing cmd-file).
// The repo's working tree is never touched; the detached worktree is removed
// in a finally block on every path.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const LOCKFILE_CANDIDATES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb'];

// Split a cmd-file into commands by blank lines. Within a segment, comment
// lines are dropped, a trailing unescaped backslash joins the next line
// directly (backslash and newline removed), other lines are rejoined with
// newlines so bash -c can run a multi-line command as one unit.
function parseCmdFile(text) {
  const segments = [];
  let current = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') {
      if (current.length) { segments.push(current); current = []; }
    } else {
      current.push(line);
    }
  }
  if (current.length) segments.push(current);
  const commands = [];
  for (const segment of segments) {
    const lines = segment.filter((l) => !l.trim().startsWith('#'));
    let joined = '';
    for (let i = 0; i < lines.length; i += 1) {
      let line = lines[i];
      const trailingBackslashes = line.match(/\\+$/)?.[0].length || 0;
      if (trailingBackslashes % 2 === 1) {
        joined += line.slice(0, -1);
        // Continuation: next line joins directly, without the newline.
        continue;
      }
      joined += line;
      if (i < lines.length - 1) joined += '\n';
    }
    if (joined.trim()) commands.push(joined);
  }
  return commands;
}

// Symlink <wt>/node_modules to <repo>/node_modules only when the source has a
// node_modules directory, the worktree has none yet, and a lockfile present
// on both sides (working tree and resolvedSha) has identical sha256.
// Returns true when mounted.
function maybeMountNodeModules(repo, resolvedSha, wt) {
  const src = path.resolve(repo, 'node_modules');
  const dest = path.join(wt, 'node_modules');
  try { if (fs.lstatSync(dest)) return false; } catch { /* dest absent: ok */ }
  let srcStat;
  try { srcStat = fs.statSync(src); } catch { return false; }
  if (!srcStat.isDirectory()) return false;
  for (const name of LOCKFILE_CANDIDATES) {
    let workBytes;
    try { workBytes = fs.readFileSync(path.join(repo, name)); } catch { continue; }
    const shown = spawnSync('git', ['-C', repo, 'show', `${resolvedSha}:${name}`], { maxBuffer: 64 * 1024 * 1024 });
    if (shown.error || shown.status !== 0 || !shown.stdout) continue;
    const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    if (hash(workBytes) === hash(shown.stdout)) {
      try { fs.symlinkSync(src, dest, 'dir'); return true; } catch { return false; }
    }
  }
  return false;
}

function parseArgs(argv) {
  const opts = { repo: '', base: '', cmdFile: '', timeout: 300 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo') opts.repo = argv[++i] || '';
    else if (arg === '--base') opts.base = argv[++i] || '';
    else if (arg === '--cmd-file') opts.cmdFile = argv[++i] || '';
    else if (arg === '--timeout') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0) return { error: `--timeout must be a positive integer, got: ${argv[i]}` };
      opts.timeout = n;
    } else return { error: `unknown argument: ${arg}` };
  }
  if (!opts.repo) return { error: '--repo is required' };
  if (!opts.base) return { error: '--base is required' };
  if (!opts.cmdFile) return { error: '--cmd-file is required' };
  return { opts };
}

function emit(result, code) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(code);
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    emit({ status: 'preflight_error', base: parsed.opts ? parsed.opts.base : '', commands: [], node_modules_mounted: false, error: parsed.error }, 2);
    return;
  }
  const { repo, base, cmdFile, timeout } = parsed.opts;
  let cmdText;
  try {
    cmdText = fs.readFileSync(cmdFile, 'utf8');
  } catch (e) {
    emit({ status: 'preflight_error', base: '', commands: [], node_modules_mounted: false, error: `cmd-file not readable: ${cmdFile}: ${e.message}` }, 2);
    return;
  }
  const commands = parseCmdFile(cmdText);
  const resolved = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', `${base}^{commit}`], { encoding: 'utf8' });
  if (resolved.error || resolved.status !== 0 || !resolved.stdout.trim()) {
    emit({ status: 'preflight_error', base: '', commands: [], node_modules_mounted: false, error: `base not resolvable: ${base} in ${repo}` }, 2);
    return;
  }
  const resolvedSha = resolved.stdout.trim();
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'base-preflight-'));
  const wt = path.join(tmpdir, 'wt');
  let outcome = null;
  try {
    const add = spawnSync('git', ['-C', repo, 'worktree', 'add', '--detach', wt, resolvedSha], { encoding: 'utf8' });
    if (add.error || add.status !== 0) {
      outcome = { result: { status: 'preflight_error', base: resolvedSha, commands: [], node_modules_mounted: false, error: `git worktree add failed for ${resolvedSha}: ${(add.stderr || add.stdout || '').trim().slice(0, 300)}` }, code: 2 };
    } else {
      const nodeModulesMounted = maybeMountNodeModules(repo, resolvedSha, wt);
      fs.mkdirSync(path.join(wt, '.home'), { recursive: true });
      const env = { ...process.env, TMPDIR: '/tmp', HOME: path.join(wt, '.home') };
      const results = [];
      let anyRed = false;
      for (const cmd of commands) {
        const run = spawnSync('timeout', [String(timeout), 'bash', '-c', cmd], { cwd: wt, env, encoding: 'utf8', timeout: (timeout + 30) * 1000 });
        const rc = typeof run.status === 'number' ? run.status : 1;
        const entry = { cmd, rc };
        if (rc === 124) entry.note = 'timeout';
        if (rc !== 0) anyRed = true;
        results.push(entry);
      }
      outcome = anyRed
        ? { result: { status: 'base_red', base: resolvedSha, commands: results, node_modules_mounted: nodeModulesMounted, error: null }, code: 1 }
        : { result: { status: 'base_green', base: resolvedSha, commands: results, node_modules_mounted: nodeModulesMounted, error: null }, code: 0 };
    }
  } finally {
    try { spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt], { encoding: 'utf8' }); } catch { /* best effort */ }
    try { fs.rmSync(tmpdir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  emit(outcome.result, outcome.code);
}

if (require.main === module) main();
