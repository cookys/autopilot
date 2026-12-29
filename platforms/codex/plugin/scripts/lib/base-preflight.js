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
// --cmd-file: one acceptance command per line; blank lines and #-comments skipped.
// Each command runs via `timeout <timeout> bash -c` inside a detached worktree
// of <base>, with TMPDIR=/tmp and HOME=<tmpdir>/.home. Stdout is one JSON line:
//   {"status":"base_green"|"base_red"|"preflight_error","base":"<resolved sha>",
//    "commands":[{"cmd":"...","rc":0}],"error":null}
// Exit 0 base_green, 1 base_red (rc 124 timeout counts as base_red, note:"timeout"),
// 2 preflight_error (unresolvable base, worktree failure, missing cmd-file).
// The repo's working tree is never touched; the detached worktree is removed
// in a finally block on every path.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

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
    emit({ status: 'preflight_error', base: parsed.opts ? parsed.opts.base : '', commands: [], error: parsed.error }, 2);
    return;
  }
  const { repo, base, cmdFile, timeout } = parsed.opts;
  let cmdText;
  try {
    cmdText = fs.readFileSync(cmdFile, 'utf8');
  } catch (e) {
    emit({ status: 'preflight_error', base: '', commands: [], error: `cmd-file not readable: ${cmdFile}: ${e.message}` }, 2);
    return;
  }
  const commands = cmdText.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const resolved = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', `${base}^{commit}`], { encoding: 'utf8' });
  if (resolved.error || resolved.status !== 0 || !resolved.stdout.trim()) {
    emit({ status: 'preflight_error', base: '', commands: [], error: `base not resolvable: ${base} in ${repo}` }, 2);
    return;
  }
  const resolvedSha = resolved.stdout.trim();
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'base-preflight-'));
  const wt = path.join(tmpdir, 'wt');
  let outcome = null;
  try {
    const add = spawnSync('git', ['-C', repo, 'worktree', 'add', '--detach', wt, resolvedSha], { encoding: 'utf8' });
    if (add.error || add.status !== 0) {
      outcome = { result: { status: 'preflight_error', base: resolvedSha, commands: [], error: `git worktree add failed for ${resolvedSha}: ${(add.stderr || add.stdout || '').trim().slice(0, 300)}` }, code: 2 };
    } else {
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
        ? { result: { status: 'base_red', base: resolvedSha, commands: results, error: null }, code: 1 }
        : { result: { status: 'base_green', base: resolvedSha, commands: results, error: null }, code: 0 };
    }
  } finally {
    try { spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt], { encoding: 'utf8' }); } catch { /* best effort */ }
    try { fs.rmSync(tmpdir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  emit(outcome.result, outcome.code);
}

if (require.main === module) main();
