'use strict';

// fold-upstream.js — review base for generation >= 2 when the branch merged its target branch
// (develop) after the previous reviewed head. A plain reviewed_head..head diff then carries every
// change the merge brought in. The fold replaces the base with the tree of
// `git merge-tree reviewed_head <M^2>` (the previous head with that upstream already merged), so the
// diff holds the branch's own work only. Shared by hetero-review-loop.js (collect) and
// check-phase-review-receipt.js (re-derivation from range.json's folded_upstream record).

const { spawnSync } = require('child_process');

function git(repoRoot, args) {
  return spawnSync('git', args, { cwd: repoRoot || process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function revParse(repoRoot, rev) {
  const r = git(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`]);
  return r.status === 0 ? r.stdout.trim() : '';
}

// The merge target is trusted only when it is on the fetched mainline: reachable from (or equal to)
// the resolved mainline ref (autopilot.trunk -> origin/HEAD -> origin/develop -> origin/main). Without
// this anchor a branch could name its own head (or a side branch it merged) as the target and fold its
// own unreviewed changes out of the diff.
function resolveMainlineRef(repoRoot) {
  const cfg = git(repoRoot, ['config', '--get', 'autopilot.trunk']);
  if (cfg.status === 0 && cfg.stdout.trim()) {
    const val = cfg.stdout.trim();
    if (revParse(repoRoot, val)) return val;
  }
  const sym = git(repoRoot, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (sym.status === 0 && sym.stdout.trim()) {
    const ref = sym.stdout.trim();
    if (revParse(repoRoot, ref)) return ref;
  }
  for (const ref of ['refs/remotes/origin/develop', 'refs/remotes/origin/main']) {
    if (revParse(repoRoot, ref)) return ref;
  }
  return null;
}
function anchorProblem(repoRoot, target) {
  const mainlineRef = resolveMainlineRef(repoRoot);
  if (!mainlineRef) return 'no mainline ref found (checked autopilot.trunk, origin/HEAD, origin/develop, origin/main): run git fetch origin first (the fold anchors its merge target there)';
  const mainline = revParse(repoRoot, mainlineRef);
  if (!mainline) return `${mainlineRef} does not resolve to a commit: run git fetch origin first (the fold anchors its merge target there)`;
  if (git(repoRoot, ['merge-base', '--is-ancestor', target, mainline]).status !== 0) {
    return `merge target ${target} is not reachable from ${mainlineRef} (${mainline}): only the mainline can be folded out of the review diff`;
  }
  return '';
}

// Returns null when nothing folds, else { merges: [M], upstream: [M^2], base_tree, merge_target }.
// Throws on a conflicting merge-tree (no silent fallback) or an unresolvable explicit merge target.
// mergeTarget '' / undefined = default resolved mainline, skipped quietly when no mainline ref exists.
function computeFold(repoRoot, base, head, mergeTarget) {
  let target = '';
  if (mergeTarget) {
    target = revParse(repoRoot, mergeTarget);
    if (!target) throw new Error(`--merge-target '${mergeTarget}' does not resolve to a commit`);
    const ap = anchorProblem(repoRoot, target);
    if (ap) throw new Error(`--merge-target '${mergeTarget}': ${ap}`);
  } else {
    const ref = resolveMainlineRef(repoRoot);
    target = ref ? revParse(repoRoot, ref) : '';
    if (!target) return null;
  }
  const lst = git(repoRoot, ['rev-list', '--first-parent', '--merges', `${base}..${head}`]);
  if (lst.status !== 0) throw new Error(`git rev-list --first-parent ${base}..${head} failed: ${lst.stderr}`);
  for (const m of lst.stdout.split('\n').filter(Boolean)) { // newest first: the latest qualifying merge wins
    const p = git(repoRoot, ['rev-parse', `${m}^2`]);
    if (p.status !== 0) continue;
    const second = p.stdout.trim();
    if (git(repoRoot, ['merge-base', '--is-ancestor', second, target]).status !== 0) continue;
    return deriveBaseTree(repoRoot, base, m, second, target);
  }
  return null;
}

function deriveBaseTree(repoRoot, base, merge, second, target) {
  const mt = git(repoRoot, ['merge-tree', '--write-tree', '--name-only', base, second]);
  if (mt.status === 1) {
    const paths = [];
    for (const l of mt.stdout.split('\n').slice(1)) { if (l === '') break; paths.push(l); }
    throw new Error(`cannot fold upstream: merging ${second} (second parent of merge ${merge}) into reviewed head ${base} conflicts in: ${paths.join(', ') || '(see git merge-tree)'}; merge the target into the previously reviewed head first, or collect with --full-range`);
  }
  if (mt.status !== 0) throw new Error(`git merge-tree --write-tree ${base} ${second} failed: ${mt.stderr || mt.stdout}`);
  return { merges: [merge], upstream: [second], base_tree: mt.stdout.split('\n')[0].trim(), merge_target: target };
}

// Checker side: recompute from the recorded upstream and compare the base tree. Returns a problem
// string or ''.
function verifyFold(repoRoot, base, head, rec) {
  if (!rec || typeof rec !== 'object' || !Array.isArray(rec.merges) || rec.merges.length !== 1
      || !Array.isArray(rec.upstream) || rec.upstream.length !== 1
      || typeof rec.base_tree !== 'string' || typeof rec.merge_target !== 'string') {
    return 'folded_upstream record is malformed';
  }
  const [m] = rec.merges; const [u] = rec.upstream;
  if (!revParse(repoRoot, rec.merge_target)) return `recorded merge target ${rec.merge_target} does not resolve to a commit (gone after a rewrite of the target branch?); collect the generation again`;
  const ap = anchorProblem(repoRoot, rec.merge_target);
  if (ap) return ap;
  const lst = git(repoRoot, ['rev-list', '--first-parent', '--merges', `${base}..${head}`]).stdout.split('\n').filter(Boolean);
  if (!lst.includes(m)) return `folded merge ${m} is not a first-parent merge in ${base}..${head}`;
  const p = git(repoRoot, ['rev-parse', `${m}^2`]);
  if (p.status !== 0 || p.stdout.trim() !== u) return `folded upstream ${u} is not the second parent of ${m}`;
  if (git(repoRoot, ['merge-base', '--is-ancestor', u, rec.merge_target]).status !== 0) return `folded upstream ${u} is not an ancestor of the recorded merge target ${rec.merge_target}`;
  for (const other of lst) { // the fold must use the newest qualifying merge
    if (other === m) break;
    const q = git(repoRoot, ['rev-parse', `${other}^2`]);
    if (q.status === 0 && git(repoRoot, ['merge-base', '--is-ancestor', q.stdout.trim(), rec.merge_target]).status === 0) {
      return `a newer qualifying merge ${other} exists in ${base}..${head}; the fold must use the latest`;
    }
  }
  let d;
  try { d = deriveBaseTree(repoRoot, base, m, u, rec.merge_target); } catch (e) { return e.message; }
  if (d.base_tree !== rec.base_tree) return `folded base tree mismatch: recorded ${rec.base_tree}, recomputed ${d.base_tree}`;
  return '';
}

module.exports = { computeFold, verifyFold };
