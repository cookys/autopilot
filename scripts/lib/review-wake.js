#!/usr/bin/env node
'use strict';

// review-wake.js — one fleet MESSAGE to the project chair when an automatic review reaches a
// FINAL conclusion. Shared by both review exits so neither can wake the chair on its own terms:
//
//   node scripts/lib/review-wake.js --repo-root <dir> --task <id> --branch <b> --head <40-hex>
//        --conclusion accept|human --verdict <v> --review-file <path> --next <text>
//
//   notify({repoRoot, task, branch, head, conclusion, verdict, reviewFile, next}, env)
//     -> { sent: true, mode } | { sent: false, reason }   — NEVER throws
//
// A ticket comment is a record; a message is a wake-up. The comment stays where it is (the
// ticket), and this adds the one thing a comment cannot do: reach a human. Nothing here merges,
// pushes or closes — the merge stays the chair's.
//
// `conclusion` is exactly two words: `accept` (可收 — the chair may merge) and `human`
// (要人處理 — a person has to decide). Anything else is refused before anything is written.
//
// Recipient, in order:
//   1. `fleet owners <repo> --json` -> {"owners":[{"owner":"...","lead":"..."}]}: the FIRST
//      entry's lead when non-empty, else its owner. <repo> is the last path component of
//      `git -C <repoRoot> remote get-url origin` without a trailing `.git`.
//   2. `fleet task show <task> --json` (the object may be wrapped in {task:...}):
//      `assignee_addr`, else `assignee`.
//   3. Neither: one stderr line and NOTHING is sent (the claim file is dropped, so a later
//      run may try again). The address is never guessed and never invented.
// The binary is resolved through lib/fleet-task.js bin(env) (FLEET_BIN, else ~/.local/bin/fleet,
// else `fleet` on PATH).
//
// Idempotency: one claim file per (task, head-12, conclusion) under the state dir
// (AUTOPILOT_AUTO_REVIEW_STATE_DIR, else $HOME/.local/state/autopilot/auto-review — the same
// directory auto-review.js uses), named `wake-<task>-<head12>-<conclusion>.json`, created with
// flag `wx` BEFORE the send. An existing file means the wake already went out: nothing is sent.
// The claim is DROPPED when the recipient could not be resolved or the send was DEFINITELY
// refused (fleet answered with a status) — one stderr line says so and a later run may retry.
// The claim is KEPT when the outcome is UNKNOWN (spawn timeout, signal, spawn failure): the
// message may have landed, and a second wake-up on top of one that arrived is worse than none.
//
// The send goes through lib/fleet-seat-write.js seatWrite — the one fleet-write entry — with no
// `purpose` and no flags (no `--fyi`): a wake-up is a message, and parking it behind a queued
// task row would defeat the point. `{ok:true}` on either mode (direct or queued) counts as sent.
//
// Body: at most 4 lines, every field collapsed to one line, and the WHOLE string passes through
// lib/fleet-task.js shortHex (fleet refuses any text carrying a 32+ hex run as a secret):
//
//   [auto-review] 可收|要人處理 單 <task> 分支 <branch>
//   提交 <head12>；結論 <verdict>
//   審查檔 <reviewFile 或 ->
//   下一步：<next>
//
// The CLI always exits 0 and prints exactly one JSON line on stdout — a wake-up is never worth
// failing the run that asked for it over. Callers that own a JSON stdout (ticket-run.sh's
// finish(), whose stdout is the state record) must redirect this to stderr or drop it.
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const fleetTask = require('./fleet-task.js');
const { seatWrite } = require('./fleet-seat-write.js');

const GIT_TIMEOUT_MS = 60 * 1000;
const FLEET_READ_TIMEOUT_MS = 15 * 1000;
const CONCLUSIONS = new Set(['accept', 'human']);
const LABEL = { accept: '可收', human: '要人處理' };
const FLAGS = {
  '--repo-root': 'repoRoot',
  '--task': 'task',
  '--branch': 'branch',
  '--head': 'head',
  '--conclusion': 'conclusion',
  '--verdict': 'verdict',
  '--review-file': 'reviewFile',
  '--next': 'next',
};

// Whitespace runs (newlines included) collapse to single spaces: the body is capped at 4 lines,
// so a multi-line verdict or a path with a stray newline must not turn into 6.
function oneLine(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

function stateDir(env) {
  const e = env || {};
  return e.AUTOPILOT_AUTO_REVIEW_STATE_DIR
    || path.join(e.HOME || os.homedir(), '.local', 'state', 'autopilot', 'auto-review');
}

// The repository name of `git -C <repoRoot> remote get-url origin`: the last path component
// (https:// or scp-style), without a trailing `.git`. '' when origin is absent or unreadable.
function repoNameOf(repoRoot, env) {
  if (!repoRoot) return '';
  const r = spawnSync('git', ['-C', repoRoot, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env });
  if (r.error || r.status !== 0) return '';
  const url = String(r.stdout || '').trim().replace(/[/:]+$/, '');
  if (!url) return '';
  const last = url.split(/[/:]/).filter(Boolean).pop() || '';
  return last.replace(/\.git$/, '');
}

function runFleet(args, env) {
  return spawnSync(fleetTask.bin(env), args, { encoding: 'utf8', timeout: FLEET_READ_TIMEOUT_MS, env });
}

// Step 1: the project chair from `fleet owners <repo> --json` — the first entry's lead, else its
// owner. '' when the repo is unknown, the read fails, the JSON is not an object, or the entry
// names nobody.
function chairFromOwners(repoName, env) {
  if (!repoName) return '';
  let r;
  try { r = runFleet(['owners', repoName, '--json'], env); } catch { return ''; }
  if (!r || r.error || r.status !== 0) return '';
  let doc;
  try { doc = JSON.parse(String(r.stdout || '')); } catch { return ''; }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.owners)) return '';
  for (const o of doc.owners) {
    if (!o || typeof o !== 'object') continue;
    const lead = typeof o.lead === 'string' ? o.lead.trim() : '';
    const owner = typeof o.owner === 'string' ? o.owner.trim() : '';
    const who = lead || owner;
    if (who) return who;
  }
  return '';
}

// Step 2: the ticket's own holder from `fleet task show <task> --json` (possibly wrapped in
// {task:...}): assignee_addr first, assignee as the legacy fallback. '' when nobody is named.
function holderFromTask(task, env) {
  if (!task) return '';
  let r;
  try { r = runFleet(['task', 'show', String(task), '--json'], env); } catch { return ''; }
  if (!r || r.error || r.status !== 0) return '';
  let doc;
  try { doc = JSON.parse(String(r.stdout || '')); } catch { return ''; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return '';
  const t = doc.task && typeof doc.task === 'object' && !Array.isArray(doc.task) ? doc.task : doc;
  const addr = typeof t.assignee_addr === 'string' ? t.assignee_addr.trim() : '';
  if (addr) return addr;
  const asg = typeof t.assignee === 'string' ? t.assignee.trim() : '';
  return asg;
}

// The recipient and the repo name it came from (the name is reported back so the no-recipient
// line can say which repo was consulted). One git read per call, never two.
function resolveRecipient({ repoRoot, task }, env) {
  const repo = repoNameOf(repoRoot, env);
  const chair = chairFromOwners(repo, env);
  if (chair) return { to: chair, from: 'owners', repo };
  const holder = holderFromTask(task, env);
  if (holder) return { to: holder, from: 'task', repo };
  return { to: '', from: '', repo };
}

// The 4-line body. Every field is one line and the whole string is shortHex'd: fleet refuses a
// write carrying a 32+ hex run, and the head rides here as its first 12 chars anyway.
function bodyOf({ task, branch, head, conclusion, verdict, reviewFile, next }) {
  const head12 = oneLine(head).slice(0, 12);
  return fleetTask.shortHex([
    `[auto-review] ${LABEL[conclusion]} 單 ${oneLine(task)} 分支 ${oneLine(branch) || '-'}`,
    `提交 ${head12 || '-'}；結論 ${oneLine(verdict) || '-'}`,
    `審查檔 ${oneLine(reviewFile) || '-'}`,
    `下一步：${oneLine(next) || '-'}`,
  ].join('\n'));
}

// The one send. seatWrite never throws, but a wake-up must not be the thing that can: an
// unexpected throw is reported as an unknown outcome (claim kept), never as a crash.
function sendRow(to, body, env) {
  try {
    return seatWrite({ argv: ['send', to, body] }, { env });
  } catch (e) {
    return { ok: false, status: null, error: String((e && e.message) || e) };
  }
}

function notifyInner(req, env) {
  const task = oneLine(req.task);
  const head = oneLine(req.head);
  const conclusion = oneLine(req.conclusion);
  if (!task) return { sent: false, reason: 'no_task' };
  if (!head) return { sent: false, reason: 'no_head' };
  if (!CONCLUSIONS.has(conclusion)) return { sent: false, reason: `bad_conclusion:${conclusion || '-'}` };

  const head12 = head.slice(0, 12);
  const dir = stateDir(env);
  const claim = path.join(dir, `wake-${task}-${head12}-${conclusion}.json`);
  // Claim BEFORE sending: two runs for the same (task, head, conclusion) must not wake the
  // chair twice. An unwritable state dir fails closed — no wake-up, and one line saying why.
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(claim, JSON.stringify({
      task, head12, conclusion, verdict: oneLine(req.verdict), branch: oneLine(req.branch), claimed_ms: Date.now(),
    }), { flag: 'wx' });
  } catch (e) {
    if (e && e.code === 'EEXIST') return { sent: false, reason: 'already_sent' };
    const reason = `state unwritable: ${oneLine(e && e.message).slice(0, 120) || 'unknown'}`;
    process.stderr.write(`review-wake: not sent for ${task}: ${reason}\n`);
    return { sent: false, reason };
  }

  // Drop the claim and say so on stderr: nothing was delivered, so a later run may try again.
  const release = (reason) => {
    try { fs.rmSync(claim, { force: true }); } catch { /* best effort */ }
    process.stderr.write(`review-wake: ${reason}\n`);
    return { sent: false, reason };
  };

  const { to, from, repo } = resolveRecipient(req, env);
  if (!to) {
    return release(`no recipient for ${task} (repo ${repo || 'unknown'}): not sent`);
  }

  const body = bodyOf({ ...req, task, head, conclusion });
  const res = sendRow(to, body, env);
  if (res && res.ok) {
    // Best effort: what actually went out, so the claim file is evidence and not just a lock.
    // `message_id` is written ONLY when the courier acked one — a send with no ack id leaves the
    // key out entirely, so a reader can tell "went out, no id known" from "went out, id null".
    // Either way the wake-up already went out and is reported as sent.
    const messageId = typeof res.message_id === 'string' && res.message_id ? res.message_id : '';
    try {
      fs.writeFileSync(claim, JSON.stringify({
        task, head12, conclusion, verdict: oneLine(req.verdict), branch: oneLine(req.branch),
        to, from, mode: res.mode || 'direct',
        ...(messageId ? { message_id: messageId } : {}),
        sent_ms: Date.now(),
      }));
    } catch { /* the claim already exists; recording the send is a nicety */ }
    return { sent: true, mode: res.mode || 'direct', to, from };
  }
  const error = oneLine(res && res.error) || 'send failed';
  // UNKNOWN outcome (timeout, signal, spawn failure — no fleet status): the message may have
  // landed, so the claim stays and no second wake-up goes out. A definite refusal (fleet
  // answered with a status) means nothing was delivered: drop the claim so a rerun can retry.
  if (res && res.status != null && !/timed out/i.test(error)) {
    return release(`send refused (${error}) to ${to}: claim dropped, a later run may retry`);
  }
  process.stderr.write(`review-wake: send outcome unknown (${error}) to ${to} for ${task}: claim kept, not resent\n`);
  return { sent: false, reason: `send outcome unknown: ${error}`, to };
}

/** Send the chair one wake-up message for a final review conclusion. Never throws. */
function notify(req, env = process.env) {
  try {
    return notifyInner(req || {}, env || process.env);
  } catch (e) {
    const reason = `error: ${oneLine(e && e.message) || 'unknown'}`;
    process.stderr.write(`review-wake: not sent: ${reason}\n`);
    return { sent: false, reason };
  }
}

function parseArgs(argv) {
  const out = {};
  const unknown = [];
  for (let i = 0; i < argv.length; i++) {
    const key = FLAGS[argv[i]];
    if (!key) { unknown.push(argv[i]); continue; }
    if (i + 1 >= argv.length) return { error: `${argv[i]} requires a value` };
    out[key] = argv[++i];
  }
  if (unknown.length) return { error: `unknown argument ${unknown[0]}` };
  return { args: out };
}

// `notify` is the whole contract; the helpers above stay private so no caller can grow a
// second way to wake the chair (a hand-built body, a hand-picked claim path).
module.exports = { notify };

if (require.main === module) {
  const parsed = parseArgs(process.argv.slice(2));
  const req = parsed.error ? { task: '', head: '', conclusion: '' } : parsed.args;
  const res = parsed.error ? { sent: false, reason: parsed.error } : notify(req, process.env);
  process.stdout.write(`${JSON.stringify(res)}\n`);
  process.exitCode = 0;
}