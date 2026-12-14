#!/usr/bin/env node
'use strict';

// disk-refused-dispatches.js — the record of dispatches that produced no commit (the disk guard is one kind).
//
//   node scripts/lib/disk-refused-dispatches.js record --task <26-id or empty> --branch <branch> \
//     [--label <label or empty>] [--prompt-file <brief path>] --reason <one line> --rerun <one line> \
//     [--kind <^[a-z_]+$, default refused>]
//   node scripts/lib/disk-refused-dispatches.js clear --task <26-id>
//   node scripts/lib/disk-refused-dispatches.js list [--json]
//
// record: append one JSON line to disk-refused.jsonl in the dispatch-runs directory.
// clear:  remove every row with the same task id (rewrite + atomic rename). Empty task: no-op.
// list:   read-only; print the rows still awaiting a redispatch (task, branch, brief, reason, rerun
//         command, one row each). No rows: one line 「無未產出提交的派工」 and exit 0.
// Directory: same order the dispatch rails resolve their runs directory — $AUTOPILOT_DISPATCH_RUNS_DIR,
// else $MANIFEST_DIR_PATH (the ensured runs dir the rail already holds), else runtime-paths.js railRunsDir
// (the fast-tmp default applied first, then the RAM-backed chain — 01M9PJ17: a bare ${TMPDIR:-/tmp} here
// read a DIFFERENT directory than the rail wrote). One require beyond Node built-ins: the sibling
// runtime-paths module (no new dependency class; the rails already run it).
//
// The rails call record/clear best-effort (|| true): a failure here NEVER changes a dispatch result.
// Exit 0 ok, 2 usage error. Node >= 20.10, built-ins only. Test: scripts/lib/disk-refused-dispatches.test.js.

const fs = require('fs');
const path = require('path');
const { railRunsDir } = require('./runtime-paths');

const FILE_NAME = 'disk-refused.jsonl';
const EMPTY_LINE = '無未產出提交的派工';

function resolveRunsDir(env = process.env) {
  if (env.AUTOPILOT_DISPATCH_RUNS_DIR) return env.AUTOPILOT_DISPATCH_RUNS_DIR;
  if (env.MANIFEST_DIR_PATH) return env.MANIFEST_DIR_PATH;
  return railRunsDir(env);
}

function filePath(env = process.env) {
  return path.join(resolveRunsDir(env), FILE_NAME);
}

function readRows(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_e) { return []; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch (_e) { /* a corrupt line never blocks the rest */ }
  }
  return rows;
}

function usage(msg) {
  process.stderr.write(`disk-refused-dispatches: ${msg}\nusage: disk-refused-dispatches.js record|clear|list ...\n`);
  process.exit(2);
}

function parseFlags(argv, required) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
    if (!m) usage(`unexpected argument: ${a}`);
    const name = m[1];
    let value;
    if (m[2] !== undefined) value = m[2];
    else if (i + 1 < argv.length) value = argv[++i];
    else usage(`--${name} requires a value`);
    out[name] = value;
  }
  for (const name of required) {
    if (!(name in out) || out[name] === '') usage(`--${name} is required`);
  }
  return out;
}

function cmdRecord(argv, env) {
  const f = parseFlags(argv, ['branch', 'reason', 'rerun']);
  const kind = f.kind === undefined ? 'refused' : f.kind;
  if (!/^[a-z_]+$/.test(kind)) usage(`--kind must match ^[a-z_]+$ (got: ${kind})`);
  const row = {
    at: new Date().toISOString(),
    kind,
    task: f.task || '',
    branch: f.branch,
    label: f.label || '',
    prompt_file: f['prompt-file'] || '',
    reason: f.reason,
    rerun: f.rerun,
  };
  const file = filePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + '\n');
}

function cmdClear(argv, env) {
  const f = parseFlags(argv, []);
  if (!f.task) return; // 單號空就不動: an unnamed dispatch clears nothing, and is not an error
  const file = filePath(env);
  if (!fs.existsSync(file)) return; // nothing recorded, nothing to clear
  const rows = readRows(file);
  const kept = rows.filter((r) => !(r && typeof r === 'object' && r.task === f.task));
  if (kept.length === rows.length) return; // no row for this task: leave the file untouched
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''));
    fs.renameSync(tmp, file);
  } catch (_e) {
    try { fs.rmSync(tmp, { force: true }); } catch (_e2) { /* best-effort */ }
    throw _e;
  }
}

function cmdList(argv, env) {
  let asJson = false;
  for (const a of argv) {
    if (a === '--json') asJson = true;
    else usage(`unexpected argument: ${a}`);
  }
  const rows = readRows(filePath(env));
  if (asJson) {
    process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
    return;
  }
  if (rows.length === 0) {
    process.stdout.write(EMPTY_LINE + '\n');
    return;
  }
  for (const r of rows) {
    const task = (r && r.task) || '(no task)';
    const kind = (r && r.kind) || '';
    const branch = (r && r.branch) || '';
    const prompt = (r && r.prompt_file) || '';
    const reason = (r && r.reason) || '';
    const rerun = (r && r.rerun) || '';
    process.stdout.write(`task=${task}\tkind=${kind}\tbranch=${branch}\tbrief=${prompt}\treason=${reason}\trerun=${rerun}\n`);
  }
}

function main(argv = process.argv.slice(2), env = process.env) {
  const [sub, ...rest] = argv;
  switch (sub) {
    case 'record': return cmdRecord(rest, env);
    case 'clear': return cmdClear(rest, env);
    case 'list': return cmdList(rest, env);
    default: usage(`unknown subcommand: ${sub || '(none)'}`);
  }
}

if (require.main === module) main();

module.exports = { main, resolveRunsDir, filePath, readRows, FILE_NAME, EMPTY_LINE };