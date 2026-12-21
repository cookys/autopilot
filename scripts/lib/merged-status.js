#!/usr/bin/env node
'use strict';

// merged-status.js — ONE answer to two questions the repo used to ask six and five different ways:
//
//   integrationTarget(repoRoot) -> branch name   which branch this repo integrates into
//   isMerged(repoRoot, ref, target) -> { merged, how }   has `ref` already landed on `target`
//
// Every caller that needs either judgement requires this module (or runs the CLI below). Do NOT fork
// a second copy: a site that keeps its own spelling drifts, and the drift is invisible because each
// site's own tests only check that site.
//
// integrationTarget — canonical rule, taken from hooks/merge-task-status-lib.js (the hook runs on every
// Bash tool call; when this rule and another site disagree, that one wins):
//   1. the name `refs/remotes/origin/HEAD` points at (a malformed remote target is not usable, so it falls through);
//   2. else the local `develop` when it exists;
//   3. else the local `main`;
//   4. else `develop` (the finish-flow derivation's own default).
// Returns a branch NAME, never a ref: callers that need a commit resolve it against their own repo.
// `null` when repoRoot is not a git work tree (a caller that must halt can tell "no answer" from "develop").
//
// isMerged — the UNION of the criteria the six former sites used, in the order that settles fastest:
//   'ancestor'            `ref` is an ancestor of `target` (a real merge, a fast-forward, or a branch
//                         that never moved off the target).
//   'patch-equivalent'    `ref` is NOT an ancestor, but every commit it adds has a patch-equal commit on
//                         `target`. Two spellings of the patch-equality, because each covered a case the
//                         other missed:
//                           (a) `git cherry target ref` prints '-' for every commit (a cherry-pick re-land,
//                               or a branch whose commits were replayed individually);
//                           (b) the NET patch of `ref` against its merge-base equals a single commit's
//                               patch on `target` (a squash re-land: N commits became one).
//                         An empty cherry range that is not an ancestor is NOT equivalent: there is nothing
//                         to equate, so it is not merged. An empty net diff is NOT equivalent either: it
//                         rejects the orphan `commit-tree` case (a commit whose tree equals the target's
//                         sits on no ref at all and has nothing to equate).
//   'none'                known not to be merged.
//   'unknown'             git could not answer (a missing object, an unreadable repo). Never merged.
// `merged` is true only for 'ancestor' and 'patch-equivalent'. Callers that treat unknown as "leave it alone"
//   are the safe direction — reap and sweep only remove on merged === true.
//
// The containment question is answered by the criteria themselves, not by a separate ref gate. Both patch
// criteria compare PATCHES against `target`, so a "yes" already means the commit's change landed there:
// a detached HEAD whose tree merely equals the target's has an EMPTY net diff (rejected by (b)) or an
// EMPTY cherry range (rejected by (a)) — the orphan `commit-tree` case the old `containedInARef` gate was
// added for cannot reach patch-equivalent anymore. Gating on "named by some ref" instead regressed the
// real landed cases: a branch squash-merged or cherry-picked onto `target` whose temporary branch was
// then deleted reads as unmerged, which makes check-unmerged-ship alert on reviewed work that did land
// and makes repo-residue-sweep keep detached worktrees whose commits are on `target`.
//
// What this module deliberately does NOT decide, so nobody wires it into the wrong place:
//   - WHICH patch-equal commit matched (sweep reports per-commit matches; a caller that needs that
//     report keeps its own accounting on top of the yes/no answer here);
//   - whether a change was later REVERTED (sweep's reverse-apply check at the tip);
//   - whether a fleet-task trailer landed (scripts/check-fleet-task-merged.js greps commit MESSAGES,
//     which is a different question from ancestry: a commit carrying the trailer may be anywhere).
//
// CLI — one line of JSON on stdout, for the shell callers that must not link against node:
//   node scripts/lib/merged-status.js target <repo>
//     -> {"target":"develop"}                       exit 0
//     -> {"target":null}                            exit 1 (not a git work tree)
//   node scripts/lib/merged-status.js merged <repo> <ref> [target]
//     -> {"merged":true,"how":"ancestor","ref":"<sha>","target":"develop"}   exit 0
//     -> {"merged":false,"how":"none",...}          exit 0 (a definite answer is not a CLI error)
//     -> {"merged":false,"how":"unknown",...}      exit 0 (git could not answer)
//     -> usage / unresolvable repo or ref          exit 2
// `target` is optional on `merged`: omitted, it is derived by integrationTarget (and reported back, so a
// shell caller can echo the branch it actually measured against).
//
// Node built-ins only. git runs through spawnSync with an argv array, never a shell.

const { spawnSync } = require('child_process');

const GIT_ENV = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };

// Process-level "do not start another git call" guard, set by callers that run under a deadline
// (repo-residue-sweep's scan): a call begun after the deadline would break the one-in-flight bound.
// Null for every other caller: the guard is a no-op unless a deadline owner installs it.
let gitGuard = null;
function setGitGuard(fn) { gitGuard = typeof fn === 'function' ? fn : null; }

function git(repo, args, opts = {}) {
  if (gitGuard && gitGuard()) return { ok: false, status: null, out: '', err: 'git call refused by the caller guard' };
  const r = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    timeout: opts.timeout || 30000,
    maxBuffer: opts.maxBuffer || 64 * 1024 * 1024,
    input: opts.input,
    env: opts.env || GIT_ENV,
  });
  return { ok: !r.error && r.status === 0, status: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function isGitRepo(repo) {
  return git(repo, ['rev-parse', '--is-inside-work-tree']).ok;
}

// ---- integration target -------------------------------------------------------------------------------------------------

function integrationTarget(repoRoot) {
  if (!isGitRepo(repoRoot)) return null;
  // 1. origin/HEAD. Only a well-formed `refs/remotes/origin/<name>` counts; anything else (a bare branch
  //    name, a nested path, an empty value) is a malformed remote target and falls through to the locals.
  const head = git(repoRoot, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  const mm = head.ok && /^refs\/remotes\/origin\/([^/\s][^\s]*)$/.exec(head.out.trim());
  if (mm) return mm[1];
  // 2-3. the unique local trunk. develop wins when both exist.
  const has = (b) => git(repoRoot, ['rev-parse', '--verify', '-q', `refs/heads/${b}`]).ok;
  if (has('develop')) return 'develop';
  if (has('main')) return 'main';
  // 4. nothing to go on: the finish-flow derivation's own default.
  return 'develop';
}

// ---- merged? -------------------------------------------------------------------------------------------------------------

// Criterion 2a: every commit `ref` adds has a patch-equal commit on `target` (git cherry, all '-').
function cherryEquivalent(repo, ref, target) {
  const cherry = git(repo, ['cherry', target, ref]);
  if (!cherry.ok) return null;
  const lines = cherry.out ? cherry.out.split('\n').filter(Boolean) : [];
  // An empty range that is not an ancestor has nothing to equate: not merged, not "unknown".
  if (lines.length === 0) return false;
  for (const line of lines) {
    if (!/^([+-]) [0-9a-f]{7,64}\b/.test(line)) return null; // a line we cannot read is not a verdict
    if (line[0] !== '-') return false;
  }
  return true;
}

// One process, one git common dir: a commit sha's stable patch-id does not change, and the
// base..target windows of many refs overlap. Failures are not stored.
const patchIdByCommonDir = new Map();

function patchCacheFor(repo) {
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common.ok) return new Map();
  const key = common.out.trim();
  if (!key) return new Map();
  let cache = patchIdByCommonDir.get(key);
  if (!cache) {
    cache = new Map();
    patchIdByCommonDir.set(key, cache);
  }
  return cache;
}

// Fill cache for shas that are missing. One `git log -p` over stdin, not one per sha and not
// one per ref. Returns false when git could not answer; the cache is left unchanged then.
function cachePatchIds(repo, cache, shas) {
  const missing = [];
  for (const sha of shas) if (!cache.has(sha)) missing.push(sha);
  if (missing.length === 0) return true;
  const log = git(repo, ['log', '-p', '--no-walk=unsorted', '--stdin', '--format=commit %H'], {
    input: `${missing.join('\n')}\n`,
  });
  if (!log.ok) return false;
  const ids = git(repo, ['patch-id', '--stable'], { input: log.out });
  if (!ids.ok) return false;
  const found = new Map();
  for (const line of ids.out.split('\n')) {
    if (!line) continue;
    const sp = line.indexOf(' ');
    if (sp <= 0) continue;
    const id = line.slice(0, sp);
    const sha = line.slice(sp + 1).trim();
    if (id && /^[0-9a-f]{7,64}$/.test(sha)) found.set(sha, id);
  }
  for (const sha of missing) cache.set(sha, found.get(sha) || '');
  return true;
}

// Criterion 2b: the branch's net change against the merge-base equals ONE commit's patch on target (squash re-land).
function squashEquivalent(repo, ref, target) {
  const mb = git(repo, ['merge-base', ref, target]);
  // Exit 1 is "no common ancestor": a known miss. Any other failure is unverifiable.
  if (mb.status !== 0) return mb.status === 1 ? false : null;
  const base = mb.out.trim();
  if (!base) return false;
  const net = git(repo, ['diff', base, ref]);
  if (!net.ok) return null;
  // An empty net change is NOT evidence of a squash re-land: `ref` could be an orphan `commit-tree` whose
  // tree happens to equal the target's — such a commit sits on no ref at all and has nothing to land, so
  // calling it merged would let a reaper drop the only name for it. The empty range is the rejection.
  if (net.out === '') return false;
  const want = git(repo, ['patch-id', '--stable'], { input: net.out });
  const wantId = want.ok ? (want.out.split(' ')[0] || '') : '';
  if (!wantId) return null;
  // Same selection as `git log -p --no-merges -n 500 <base>..<target>`: the first 500 non-merge
  // commits in that range, not "whatever is in the latest 500 of target".
  const listed = git(repo, ['rev-list', '--no-merges', '-n', '500', `${base}..${target}`]);
  if (!listed.ok) return null;
  const shas = listed.out.split('\n').filter(Boolean);
  const cache = patchCacheFor(repo);
  if (!cachePatchIds(repo, cache, shas)) return null;
  return shas.some((sha) => cache.get(sha) === wantId);
}

// { merged:boolean, how:'ancestor'|'patch-equivalent'|'none'|'unknown' }
function isMerged(repoRoot, ref, target) {
  if (!ref || typeof ref !== 'string') return { merged: false, how: 'unknown' };
  // The ref must be a commit this repo knows about. A head object that never arrived is unknown, never merged.
  if (!git(repoRoot, ['cat-file', '-e', `${ref}^{commit}`]).ok) return { merged: false, how: 'unknown' };
  const tgt = target || integrationTarget(repoRoot);
  if (!tgt) return { merged: false, how: 'unknown' };
  if (!git(repoRoot, ['rev-parse', '--verify', '--quiet', `${tgt}^{commit}`]).ok) return { merged: false, how: 'unknown' };

  const anc = git(repoRoot, ['merge-base', '--is-ancestor', ref, tgt]);
  if (anc.status === 0) return { merged: true, how: 'ancestor' };
  if (anc.status !== 1) return { merged: false, how: 'unknown' }; // git itself failed: no verdict

  // Not an ancestor. Two independent patch-equality criteria; a null from either is not a verdict, and a
  // definite false from either is a definite false (the criteria are ORed, but "unknown" outranks both so
  // an unreadable repo never reads as merged).
  //
  // No ref-containment gate here on purpose. Both criteria compare patches AGAINST `target`, so a true
  // answer already means the commit's change landed there — including when the branch was squash-merged
  // or cherry-picked and then deleted (the commit survives through the re-land, and `git cherry`/the net
  // diff still reach it). The orphan case the gate was once added for (an empty-tree `commit-tree`) is
  // rejected by the criteria themselves: its net diff is empty and its cherry range is empty.
  const cherry = cherryEquivalent(repoRoot, ref, tgt);
  if (cherry !== true) {
    const squash = squashEquivalent(repoRoot, ref, tgt);
    if (squash !== true) return (cherry === null || squash === null) ? { merged: false, how: 'unknown' } : { merged: false, how: 'none' };
  }
  return { merged: true, how: 'patch-equivalent' };
}

module.exports = { integrationTarget, isMerged, setGitGuard };

// ---- CLI ---------------------------------------------------------------------------------------------------------------

function cli(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'target') {
    const repo = rest[0];
    if (!repo) { process.stderr.write('usage: merged-status.js target <repo>\n'); return 2; }
    const target = integrationTarget(repo);
    if (target === null) { process.stderr.write(`merged-status: not a git work tree: ${repo}\n`); return 1; }
    process.stdout.write(`${JSON.stringify({ target })}\n`);
    return 0;
  }
  if (cmd === 'merged') {
    const repo = rest[0];
    const ref = rest[1];
    const target = rest[2] || null;
    if (!repo || !ref) { process.stderr.write('usage: merged-status.js merged <repo> <ref> [target]\n'); return 2; }
    const r = isMerged(repo, ref, target);
    process.stdout.write(`${JSON.stringify({ merged: r.merged, how: r.how, ref, target: target || integrationTarget(repo) })}\n`);
    return 0;
  }
  process.stderr.write('usage: merged-status.js target <repo> | merged <repo> <ref> [target]\n');
  return 2;
}

if (require.main === module) process.exit(cli(process.argv.slice(2)));