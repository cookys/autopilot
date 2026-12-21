#!/usr/bin/env node
// repair-class-ancestry.js — the DEFAULT class command for completion-repair.js
// (Fleet-Task 01MA5W02MYSEETXQCZ0JQA920E, PM decision msg 01MAD035VD option A).
//
// Invoked the way completion-repair.js runs every class command (runRepair): with NO
// arguments, cwd = the isolated repair worktree checked out at the rejected tip, so
//   commit sha = `git rev-parse HEAD` in cwd (the rejected tip),
//   repo       = the worktree's own repository (a linked worktree shares every ref).
// Optional overrides for direct use: --task T --repo R --commit-sha SHA.
//
// What it answers (one JSON line on stdout, exit 0 on every decided answer):
//   git fetch origin develop   (best effort — a fetch failure is NOT fatal, the cached
//                               refs/remotes/origin/develop still decides)
//   git merge-base --is-ancestor <sha> origin/develop
//     ancestor   -> {"result":"merged","merge_sha":"<40hex>"}  the FIRST merge commit on
//                  <sha>..origin/develop (git log --ancestry-path --merges --reverse,
//                  format %H), else origin/develop's own sha when no merge commit exists
//                  (a fast-forward landed the tip)
//     not merged -> {"result":"not_merged"}
// completion-repair.js reads result=merged as the merged report (the row's repair
// becomes {status:'merged',merge_sha,at} + the merge receipt; no worktree repair).
// not_merged changes nothing in the worktree, so the repair lands no_change.
// Undecidable (origin/develop unreadable, HEAD not a full sha, git log failed) is a
// non-zero exit — completion-repair reports class_cmd_failed (exit 7): fail closed.
//
// GIT_CONFIG_* scrub: the same lockdown-strip completion-repair.js gitEnv() uses — a
// sandbox that forces protocol.*.allow=never through GIT_CONFIG_COUNT/KEY_n/VALUE_n
// beats BOTH the repo config and -c flags and would break the fetch.
//
// Node >= 20.10, built-ins only. No fleet, no Claude config dir. Mirrored to
// platforms/codex/plugin/scripts/repair-class-ancestry.js.

'use strict';
const cp = require('child_process');

const isSha = (v) => /^[0-9a-f]{40}$/i.test(v);

function gitEnv() {
  const e = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const count = Number(e.GIT_CONFIG_COUNT);
  if (Number.isSafeInteger(count) && count >= 0) {
    for (let i = 0; i < count; i += 1) { delete e[`GIT_CONFIG_KEY_${i}`]; delete e[`GIT_CONFIG_VALUE_${i}`]; }
  }
  delete e.GIT_CONFIG_COUNT;
  delete e.GIT_CONFIG_PARAMETERS;
  delete e.GIT_ALLOW_PROTOCOL;
  return e;
}

function git(cwd, args) {
  // The same defensive -c flags completion-repair.js / gate-verify.js pass: nothing in
  // the repo config runs code.
  const full = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.excludesFile=/dev/null'].concat(args);
  const r = cp.spawnSync('git', full, { cwd, encoding: 'utf8', timeout: 120000, env: gitEnv() });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function die(msg) {
  process.stderr.write(`repair-class-ancestry: ${msg}\n`);
  process.exit(1);
}

// ---- args: all optional; the completion-repair invocation passes none ----
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : ''; };
const task = opt('task');
const cwd = opt('repo') || process.cwd();

// The rejected tip: the worktree's HEAD (completion-repair.js checks the worktree out
// at the rejected sha before it spawns this command).
const sha = (opt('commit-sha') || git(cwd, ['rev-parse', 'HEAD']).stdout.trim().toLowerCase());
if (!isSha(sha)) die(`commit sha unreadable in ${cwd}: run at the repair worktree (or pass --commit-sha)`);
if (task) process.stderr.write(`repair-class-ancestry: task=${task} sha=${sha.slice(0, 12)}\n`);

// 1) Best-effort refresh of origin/develop. A fetch failure is NOT fatal: the cached
// remote ref still decides (offline/sandboxed hosts stay decidable).
git(cwd, ['fetch', 'origin', 'develop']);

// 2) The destination ref must resolve — undecidable is a non-zero exit (fail closed).
let dest = '';
for (const ref of ['refs/remotes/origin/develop', 'origin/develop']) {
  const r = git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (r.status === 0 && isSha(r.stdout.trim())) { dest = r.stdout.trim().toLowerCase(); break; }
}
if (!isSha(dest)) die(`origin/develop unreadable in ${cwd}: cannot decide the ancestry`);

// 3) The ancestry decision. rc 0 = ancestor, rc 1 = not an ancestor, anything else is
// a git failure (fail closed, never a silent "not merged").
const anc = git(cwd, ['merge-base', '--is-ancestor', sha, dest]);
if (anc.status !== 0 && anc.status !== 1) die(`merge-base failed: ${anc.stderr.trim()}`);
if (anc.status === 1) {
  process.stdout.write(JSON.stringify({ result: 'not_merged' }) + '\n');
  process.exit(0);
}
// The FIRST merge commit on the path sha..origin/develop — the merge that brought the
// tip in. No merge commit (fast-forward) reports the destination sha itself.
const log = git(cwd, ['log', '--ancestry-path', '--merges', '--reverse', '--format=%H', `${sha}..${dest}`]);
if (log.status !== 0) die(`git log failed: ${log.stderr.trim()}`);
const firstMerge = (log.stdout.trim().split('\n')[0] || '').trim();
const mergeSha = isSha(firstMerge) ? firstMerge : dest;
process.stdout.write(JSON.stringify({ result: 'merged', merge_sha: mergeSha }) + '\n');
process.exit(0);
