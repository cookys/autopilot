#!/usr/bin/env node
'use strict';

// check-fleet-task-merged.js - is a fleet task id carried by a commit merged into the target branch?
//
// Why: the pre-dispatch merged-index query needs one cheap, honest answer per fleet task: has a commit
// with this `Fleet-Task: <id>` trailer already landed in the target branch? A `--grep` hit alone is not
// evidence: the id may appear mid-sentence in prose. A commit counts only when its full message carries
// a line that is exactly `Fleet-Task: <id>`.
//
// The registered-merge fallback (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174): a merge whose commit was never
// registered in the ticket's merge field reads as "not done" and gets dispatched again. When the caller
// hands the ticket over with `--task-show`, this script reads TWO more sources, in this order, and only
// after the trailer grep came up empty:
//   1. the merge field — a merge-shaped field on the task, else the `merge=<hex>` of the `[land]` line
//      land-writeback.js posts. A sha here counts only when it resolves AND is an ancestor of --target.
//   2. the progress text — only when the merge field is EMPTY. A line counts only when it says 併 or
//      merge; from a qualifying line only the sha it claims is read (after 合併提交 / `merge commit`, else
//      right after 已併 <branch>： / `merged as`). The first sha that resolves and is an ancestor of --target is the merge commit.
// A sha that does not resolve, a sha that is not on --target, and a text with no 併/merge wording are
// all "not merged": the caller keeps its original flow. Nothing here ever trusts prose alone.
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
// A git sha as it appears in ticket text: 7-40 hex, never longer (a 41+ run is a id, not a sha).
const SHA_RE = /\b[0-9a-f]{7,40}\b/g;
// The whole-value shape of the same token (a field value is the sha or nothing).
const SHA_ONLY_RE = /^[0-9a-f]{7,40}$/;
// The merge field shapes on a task row, most specific first.
const MERGE_FIELD_KEYS = ['merge_commit', 'merged_commit', 'merge_sha', 'merged_sha', 'landed_commit', 'landed_sha', 'land_merge'];
// The `[land]` line land-writeback.js posts: `[land] merge=<12 hex> target=… cleanup=… train=… …`.
const LAND_MERGE_RE = /\[land\][^\n]*?\bmerge=([0-9a-f]{7,40})\b/i;
// A progress line must SAY it merged: 併 (the character) or the word merge. Nothing else counts.
const MERGE_WORDING_RE = /(併|merge|merged)/i;
// A line that says the merge has NOT happened yet; its shas (a base, a branch tip) are no evidence.
const NOT_MERGED_RE = /(未|沒|沒有|還沒|尚未|待|不|別|等|可以|準備|才能)再?(合)?併|(not|never)\s+(yet\s+)?(been\s+)?merged|unmerged|to be merged|before merge|預計|預定|計畫|planned/i;
// The sha that follows this marker on the line is THE merge commit, ahead of any other sha on it.
const MERGE_COMMIT_MARKER_RE = /(合併提交|合併 commit|merge commit|merged commit)\s*[:：]?\s*([0-9a-f]{7,40})/i;
const MERGED_CLAIM_RE = /(已合?併(?:進|入|到)?\s*(?:(?:origin\/)?[a-z][\w./-]*)?|merged\s+(?:as|at|in))\s*[:：]?\s*([0-9a-f]{7,40})\b/i;

function oneLine(text) {
  return String(text).replace(/[\r\n]+/g, ' ').trim();
}

function gitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return env;
}

// ---- the ticket's own record (pure; no git, no fleet) -------------------------------------------------

// Every string the ticket carries as prose: its comments and its progress field, in order. Ticket
// text is UNTRUSTED data — it is only ever scanned for a sha, never executed.
function showTextParts(show) {
  const parts = [];
  const task = show && typeof show === 'object' && show.task && typeof show.task === 'object' ? show.task : show;
  if (!task || typeof task !== 'object') return parts;
  if (Array.isArray(task.comments)) {
    for (const c of task.comments) {
      if (!c || typeof c !== 'object') continue;
      const t = c.text ?? c.content ?? c.message;
      if (typeof t === 'string') parts.push(t);
    }
  }
  if (typeof task.progress === 'string') parts.push(task.progress);
  return parts;
}

// The registered merge sha, or '' when the ticket never registered one: a merge-shaped field on the
// task first, then the `merge=<hex>` of its `[land]` line. null = the field holds something that is no sha.
function registeredMergeSha(show) {
  const task = show && typeof show === 'object' && show.task && typeof show.task === 'object' ? show.task : show;
  if (!task || typeof task !== 'object') return '';
  let filled = false; // a value that is no sha (`pending`): not a merge, and not an empty field either
  for (const key of MERGE_FIELD_KEYS) {
    const v = task[key];
    if (typeof v === 'string' && SHA_ONLY_RE.test(v.trim())) return v.trim();
    if (typeof v === 'string' && v.trim() && v.trim() !== '-') filled = true;
  }
  for (const part of showTextParts(show)) {
    const m = LAND_MERGE_RE.exec(part);
    if (m) return m[1];
  }
  return filled ? null : '';
}

// Merge shas the progress text CLAIMS. Only two wordings count: the sha right after 合併提交 /
// `merge commit`, else the sha right after 已併 / 已合併 (with an optional branch name) or
// `merged as|at|in`. Any other sha on the line (a base, a branch tip) proves nothing, and a line
// that says the merge has not happened contributes none.
function progressMergeShas(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!MERGE_WORDING_RE.test(line) || NOT_MERGED_RE.test(line)) continue;
    const m = MERGE_COMMIT_MARKER_RE.exec(line) || MERGED_CLAIM_RE.exec(line);
    if (m && !out.includes(m[2])) out.push(m[2]);
  }
  return out;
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
      const text = showTextParts(show).join('\n');
      // 1. the merge field; 2. only when it is empty, the progress text.
      const registered = registeredMergeSha(show);
      const candidates = registered === '' ? progressMergeShas(text) : [registered].filter(Boolean);
      for (const sha of candidates) {
        const placed = shaOnTarget(repo, target, sha);
        if (placed.verdict === 'yes') {
          commits.push(placed.sha);
          break;
        }
      }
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

module.exports = { showTextParts, registeredMergeSha, progressMergeShas, shaOnTarget, main };