#!/usr/bin/env node
'use strict';

// check-fleet-task-merged.js - is a fleet task id carried by a commit merged into the target branch?
//
// Why: the pre-dispatch merged-index query needs one cheap, honest answer per fleet task: has a commit
// with this `Fleet-Task: <id>` trailer already landed in the target branch? A `--grep` hit alone is not
// evidence: the id may appear mid-sentence in prose. A commit counts only when its full message carries
// a line that is exactly `Fleet-Task: <id>`.
//
// The registered-merge fallback (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174): when the caller hands the ticket
// over with `--task-show` and the trailer grep came up empty, the ticket's `merge_sha` field is read. It
// counts only when it resolves in this repo AND is an ancestor of --target. Ticket prose is never read.
//
// usage: check-fleet-task-merged.js <26-char fleet task id> [--repo <dir> | --repo-root <dir>] [--target <ref>] [--task-show <file|->] [--json]
//   --repo / --repo-root   repository to search (default cwd). Only that checkout is read.
//   --target   branch the commit must be reachable from (default origin/develop)
//   --task-show  raw `fleet task show <id> --json` stdout (a path, or `-` for stdin). Optional; without
//              it the answer is the trailer grep alone, exactly as before.
//   --json     print {"merged":bool,"task":"<id>","commits":["<sha>",...]} instead of the text line.
//              The shape is byte-for-byte what it always was: the registered-merge fallback adds no
//              key, so a reader pinned to the old three fields (hooks/tests/check-fleet-task-merged
//              .test.sh asserts the whole line) stays green. Which source answered is visible
//              through `commits`: empty means no source produced a merge.
// exit: 3 merged (stdout lists the hit short shas), 0 not merged, 1 git failed, 2 usage/bad id.
// A missing target ref is a git failure (exit 1). Callers that dispatch fail open on that.
//
// Node built-ins only. git runs through spawnSync with an argv array (never a shell).

const { spawnSync } = require('child_process');
const fs = require('fs');

const TASK_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DEFAULT_TARGET = 'origin/develop';
// The merge field holds the sha or it is no merge.
const SHA_ONLY_RE = /^[0-9a-f]{7,40}$/i;

function oneLine(text) {
  return String(text).replace(/[\r\n]+/g, ' ').trim();
}

function gitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return env;
}

// The merge commit registered on the ticket (`merge_sha`), or ''. Ticket prose is never read: guessing
// a merge from wording kept finding new sentences that only mention a commit.
function registeredMergeSha(show) {
  const task = show && typeof show === 'object' && show.task && typeof show.task === 'object' ? show.task : show;
  const v = task && typeof task === 'object' ? task.merge_sha : null;
  return typeof v === 'string' && SHA_ONLY_RE.test(v.trim()) ? v.trim() : '';
}

// ---- git: does a sha actually sit on the target? --------------------------------------------------------

// Resolve `sha` in the repo and ask whether it is an ancestor of `target`. Returns
// { verdict: 'yes'|'no'|'unknown', sha }: `sha` is the resolved FULL object id on 'yes' (the
// ticket text may carry an abbreviation, and the reminder must name one commit, not a prefix),
// '' otherwise. An object that does not resolve, a target that cannot be read, or a failing git
// is 'unknown' and NEVER a merge (the caller keeps its original flow).
function shaOnTarget(repo, target, sha) {
  const unknown = { verdict: 'unknown', sha: '' };
  const rev = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', `${sha}^{commit}`], { encoding: 'utf8', env: gitEnv() });
  if (rev.error || rev.status !== 0 || rev.signal) return unknown;
  const full = String(rev.stdout || '').trim();
  if (!/^[0-9a-f]{40}$/.test(full)) return unknown;
  const anc = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', full, target], { encoding: 'utf8', env: gitEnv() });
  if (anc.error || anc.signal) return unknown;
  if (anc.status === 0) return { verdict: 'yes', sha: full };
  if (anc.status === 1) return { verdict: 'no', sha: '' };
  return unknown;
}

function main(argv) {
  let repo = process.cwd();
  let target = DEFAULT_TARGET;
  let json = false;
  let taskShowFile = '';
  let taskId = '';
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { json = true; continue; }
    if (a === '--task-show') {
      const v = argv[++i];
      if (v === undefined) {
        process.stderr.write('check-fleet-task-merged: --task-show needs a value\n');
        return 2;
      }
      taskShowFile = v;
      continue;
    }
    if (a === '--repo' || a === '--repo-root' || a === '--target') {
      const v = argv[++i];
      if (v === undefined) {
        process.stderr.write(`check-fleet-task-merged: ${a} needs a value\n`);
        return 2;
      }
      if (a === '--repo' || a === '--repo-root') repo = v; else target = v;
      continue;
    }
    if (a.startsWith('--')) {
      process.stderr.write(`check-fleet-task-merged: unknown flag ${oneLine(a)}\n`);
      return 2;
    }
    positionals.push(a);
  }
  if (positionals.length !== 1) {
    process.stderr.write('check-fleet-task-merged: usage: check-fleet-task-merged.js <26-char fleet task id> [--repo <dir> | --repo-root <dir>] [--target <ref>] [--task-show <file|->] [--json]\n');
    return 2;
  }
  taskId = positionals[0];
  if (!TASK_ID_RE.test(taskId)) {
    process.stderr.write(`check-fleet-task-merged: invalid fleet task id: ${oneLine(taskId)}\n`);
    return 2;
  }

  const r = spawnSync('git', ['-C', repo, 'log', target, '--format=%h%x00%B%x01', `--grep=${taskId}`], { encoding: 'utf8', env: gitEnv() });
  if (r.error || r.status !== 0 || r.signal) {
    const raw = r.error ? r.error.message : String(r.stderr || '');
    const detail = raw.split('\n').map((s) => s.trim()).filter(Boolean)[0]
      || (r.signal ? `git killed by ${r.signal}` : `git exited ${r.status}`);
    process.stderr.write(`check-fleet-task-merged: git log failed for target ${oneLine(target)}: ${oneLine(detail)}\n`);
    return 1;
  }

  // A commit counts only when its full message carries a line that is exactly `Fleet-Task: <id>`:
  // --grep also matches an id mentioned mid-sentence, and prose is not a trailer.
  const trailerLine = `Fleet-Task: ${taskId}`;
  const commits = [];
  for (const raw of String(r.stdout || '').split('\x01')) {
    // git appends a newline after each record's %x01 terminator: every record but the first starts with it.
    const record = raw.replace(/^\n/, '');
    if (!record) continue;
    const sep = record.indexOf('\x00');
    if (sep < 0) continue;
    const message = record.slice(sep + 1);
    if (message.split('\n').includes(trailerLine)) commits.push(record.slice(0, sep));
  }

  if (commits.length === 0 && taskShowFile) {
    // The registered-merge fallback. An unreadable show is simply no evidence: the answer stays
    // "not merged" and the caller keeps its original flow.
    let show = null;
    try {
      const raw = taskShowFile === '-'
        ? (fs.readFileSync(0, 'utf8'))
        : fs.readFileSync(taskShowFile, 'utf8');
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start !== -1 && end > start) show = JSON.parse(raw.slice(start, end + 1));
    } catch { show = null; }
    if (show && typeof show === 'object') {
      const registered = registeredMergeSha(show);
      const placed = registered ? shaOnTarget(repo, target, registered) : null;
      if (placed && placed.verdict === 'yes') commits.push(placed.sha);
    }
  }

  if (commits.length > 0) {
    process.stdout.write(json
      ? JSON.stringify({ merged: true, task: taskId, commits }) + '\n'
      : `merged ${taskId} ${commits.join(' ')}\n`);
    return 3;
  }
  process.stdout.write(json
    ? JSON.stringify({ merged: false, task: taskId, commits: [] }) + '\n'
    : `not-merged ${taskId}\n`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { registeredMergeSha, shaOnTarget, main };