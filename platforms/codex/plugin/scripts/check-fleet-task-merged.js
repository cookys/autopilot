#!/usr/bin/env node
'use strict';

// check-fleet-task-merged.js - is a fleet task id carried by a commit merged into the target branch?
//
// Why: the pre-dispatch merged-index query needs one cheap, honest answer per fleet task: has a commit
// with this `Fleet-Task: <id>` trailer already landed in the target branch? A `--grep` hit alone is not
// evidence: the id may appear mid-sentence in prose. A commit counts only when its full message carries
// a line that is exactly `Fleet-Task: <id>`.
//
// usage: check-fleet-task-merged.js <26-char fleet task id> [--repo <dir> | --repo-root <dir>] [--target <ref>] [--json]
//   --repo / --repo-root   repository to search (default cwd). Only that checkout is read.
//   --target   branch the commit must be reachable from (default origin/develop)
//   --json     print {"merged":bool,"task":"<id>","commits":["<sha>",...]} instead of the text line
// exit: 3 merged (stdout lists the hit short shas), 0 not merged, 1 git failed, 2 usage/bad id.
// A missing target ref is a git failure (exit 1). Callers that dispatch fail open on that.
//
// Node built-ins only. git runs through spawnSync with an argv array (never a shell).

const { spawnSync } = require('child_process');

const TASK_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DEFAULT_TARGET = 'origin/develop';

function oneLine(text) {
  return String(text).replace(/[\r\n]+/g, ' ').trim();
}

function gitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return env;
}

function main(argv) {
  let repo = process.cwd();
  let target = DEFAULT_TARGET;
  let json = false;
  let taskId = '';
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { json = true; continue; }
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
    process.stderr.write('check-fleet-task-merged: usage: check-fleet-task-merged.js <26-char fleet task id> [--repo <dir> | --repo-root <dir>] [--target <ref>] [--json]\n');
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

process.exit(main(process.argv.slice(2)));