'use strict';
// game-repo-gate.js — the production game-code repos never route to a cloud Chinese
// model (task 01MASSMV6GZ231ZP3GB69SF3RZ).
//
// Repo recognition is the CN dispatch gate's own judgment, not a second scheme:
// `repoRootOf` (cn-model-dispatch-gate) walks up to the nearest `.git` — a linked
// worktree's `.git` file counts exactly like a clone's `.git` directory — and the
// origin slug is `git config --get remote.origin.url` run in that root, normalized by
// the gate's `normalizeOriginSlug`. Ambient git-local variables are stripped with the
// shared git-env-sanitize list, so they cannot fake an origin.
//
// The repo list lives in routing-table.json#pace.cn_cloud_barred_repos; this module
// holds no names. Fail closed: a repo that cannot be recognized (no .git, no origin
// remote, unreadable git config) counts as barred. The local GLM seat (cc-shim to the
// own host) is a pool without the `cloud_cn` marker and is never touched by this gate.
//
// Node >= 20.10, built-ins only.

const { spawnSync } = require('child_process');
const cnGate = require('./cn-model-dispatch-gate');
const { gitLocalEnvVarNames } = require('./git-env-sanitize');

// repo root -> origin slug ('' when unrecognizable). One git spawn per working copy
// per session: the replay judges the repo once, not once per ledger row.
const slugMemo = new Map();

function repoSlugOf(cwd) {
  const root = cnGate.repoRootOf(cwd || process.cwd());
  if (!root) return '';
  if (slugMemo.has(root)) return slugMemo.get(root);
  const env = { ...process.env };
  for (const name of gitLocalEnvVarNames()) delete env[name];
  const r = spawnSync('git', ['config', '--get', 'remote.origin.url'], { cwd: root, env, encoding: 'utf8', timeout: 5000 });
  const slug = (!r.error && r.status === 0) ? cnGate.normalizeOriginSlug(String(r.stdout).trim()) : '';
  slugMemo.set(root, slug);
  return slug;
}

// true when the working copy at `cwd` may not dispatch a cloud Chinese model: the repo
// is one of pace.cn_cloud_barred_repos (owner-qualified slug or its last path segment),
// or the repo cannot be recognized at all (fail closed).
function cloudCnBarred(cwd, paceTable) {
  const slug = repoSlugOf(cwd);
  if (!slug) return true;
  const cfg = paceTable && paceTable.cn_cloud_barred_repos;
  const repos = cfg && Array.isArray(cfg.repos) ? cfg.repos : [];
  const s = slug.toLowerCase();
  return repos.some((name) => {
    const n = String(name || '').trim().toLowerCase();
    if (!n) return false;
    return s === n || s.endsWith(`/${n}`);
  });
}

module.exports = { repoSlugOf, cloudCnBarred };
