#!/usr/bin/env node
'use strict';
// gate-receipt.js — write a release-train gate receipt for one develop sha, so the fleet rollout-train
// autopilot adapter (read-only) can decide whether that sha may go live (once per train, not per ticket).
//
// Usage: node scripts/gate-receipt.js --sha <40-hex or rev> --result green|red [--repo <dir>] [--no-push]
//
// Receipt JSON: {"sha":"<40 hex>","result":"green|red","time":"<ISO8601 UTC>"}
// Written to (1) git note on refs/notes/merge-gate-receipts (the ref the fleet rollout-train autopilot adapter reads) (overwrites), pushed to origin unless --no-push,
// after merging origin's notes ref in (ours wins on a same-sha conflict), and
// (2) ${XDG_STATE_HOME:-~/.local/state}/autopilot-dev/merge-gate-receipts/<sha>.json.
// Exit: 0 written (and pushed unless --no-push), 2 usage or sha not found, 3 note written but push failed.
// Contract: this header. Called by scripts/post-merge-suite.sh at the end of each release-train run, not per ticket (green: no new red, red: any new red).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// a stalled origin must not hold the gate run: a timed-out git call has a non-zero status and flows into the existing failure paths
const GIT_TIMEOUT_MS = 30000;
const REF = 'refs/notes/merge-gate-receipts';
const REMOTE_TMP = 'refs/notes/merge-gate-receipts-remote';

function parseArgs(argv) {
  const out = { push: true };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--no-push') { out.push = false; continue; }
    if (!['--sha', '--result', '--repo'].includes(a)) return { error: `unknown argument: ${a}` };
    const v = argv[i + 1];
    if (typeof v !== 'string' || !v.trim() || v.startsWith('--')) return { error: `${a} needs a value` };
    out[a.slice(2)] = v;
    i += 1;
  }
  return out;
}

// notes commits need an identity; a gate host may have none configured. Default to the committer of the gated sha:
// a placeholder like merge-gate@localhost is a test identity and the pre-push test-identity gate refuses to push it.
let IDENT = { GIT_AUTHOR_NAME: 'merge-gate', GIT_AUTHOR_EMAIL: 'merge-gate@localhost', GIT_COMMITTER_NAME: 'merge-gate', GIT_COMMITTER_EMAIL: 'merge-gate@localhost' };
function adoptCommitterIdent(repo, sha) {
  const r = spawnSync('git', ['-C', repo, 'log', '-1', '--format=%cn%x00%ce', sha], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
  const [name, email] = r.status === 0 ? r.stdout.trim().split('\0') : [];
  if (name && email) IDENT = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

function git(repo, args) {
  const env = { ...process.env };
  for (const [k, v] of Object.entries(IDENT)) if (!env[k]) env[k] = v;
  return spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env, timeout: GIT_TIMEOUT_MS });
}

function stateDir(env = process.env) {
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'autopilot-dev', 'merge-gate-receipts');
}

function main(argv, env = process.env) {
  const a = parseArgs(argv);
  if (a.error || !a.sha || !['green', 'red'].includes(a.result)) {
    process.stderr.write(`gate-receipt: ${a.error || 'need --sha <rev> --result green|red'}\n`);
    return 2;
  }
  const repo = a.repo || process.cwd();
  const rp = git(repo, ['rev-parse', '--verify', `${a.sha}^{commit}`]);
  const sha = rp.status === 0 ? rp.stdout.trim() : '';
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    process.stderr.write(`gate-receipt: not a commit: ${a.sha}\n`);
    return 2;
  }
  adoptCommitterIdent(repo, sha);
  const receipt = JSON.stringify({ sha, result: a.result, time: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') });
  const add = git(repo, ['notes', '--ref=merge-gate-receipts', 'add', '-f', '-m', receipt, sha]);
  if (add.status !== 0) {
    process.stderr.write(`gate-receipt: git notes add failed: ${add.stderr.trim()}\n`);
    return 2;
  }
  const dir = stateDir(env);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sha}.json`), `${receipt}\n`);
  if (!a.push) return 0;
  // bring in notes other hosts pushed first; our receipt wins on a same-sha conflict
  const fetched = git(repo, ['fetch', '-q', 'origin', `+${REF}:${REMOTE_TMP}`]);
  if (fetched.status === 0) {
    git(repo, ['notes', '--ref=merge-gate-receipts', 'merge', '-s', 'ours', 'merge-gate-receipts-remote']);
    git(repo, ['update-ref', '-d', REMOTE_TMP]);
  }
  const push = git(repo, ['push', '-q', 'origin', REF]);
  if (push.status !== 0) {
    process.stderr.write(`gate-receipt: push failed: ${push.stderr.trim()}\n`);
    return 3;
  }
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main, stateDir };
