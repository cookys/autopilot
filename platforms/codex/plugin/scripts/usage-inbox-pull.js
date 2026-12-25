#!/usr/bin/env node
'use strict';
// usage-inbox-pull.js — pull daily usage blobs from the fleet inbox into $HOME/.local/state/autopilot/usage-inbox/<host>/.
//
//   node scripts/usage-inbox-pull.js [--member <seat>] [--dir <inbox>] [--limit <n, capped at 50: fleet recent's maximum>] [--task <26-char id>] [--since <YYYY-MM-DD>] [--json]
//
// Reads `fleet recent` (--member/--limit, --json), or when --task is given `fleet task show <id> --json` comments
// (fleet recent's 50-message window loses packs on a busy seat; task comments do not expire), matches every message against
// `^(dispatch-usage|usage-rows|hook-usage) <host> <YYYY-MM-DD> ref=<sha256>` (the three kinds the pushers send), keeps only those dated
// >= --since (default: yesterday, UTC), and for each ref
// fetches it into <inbox>/<host>/<kind>-<date>-<ref12>.jsonl. An existing file is skipped (idempotent re-runs); hosts outside
// [A-Za-z0-9._-]+ are skipped as bad_host. A host with several accounts sends one ref per account for the same day; the
// ref suffix keeps every pack. usage-daily-report.js and hook-usage-report.js read this directory by default.
// stdout/stderr: default one line per ref (action, host, kind, date, ref12, dest or reason), last line
// `summary fetched=<n> exists=<n> failed=<n> skipped=<n>`, then `scanned=<n> matched=<n> hosts=<host:n,...>`; --json prints one
// {inbox, rows, summary, scanned} object. Zero matched packs is exit 2 with a stderr line, never a silent success.
// Only reads `fleet recent` / `fleet task show` (and `fleet fetch` into the inbox); only writes under the inbox directory.
// Exit: 0 ok; 1 some fetch failed; 2 bad arguments or no usage pack found; 3 the fleet read failed or its output did not parse.
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MSG_RE = /^(dispatch-usage|usage-rows|hook-usage) (\S+) (\d{4}-\d{2}-\d{2}) ref=([0-9a-f]{64})\b/m;
const HOST_RE = /^[A-Za-z0-9._-]+$/;
const TASK_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FETCH_TIMEOUT_MS = 60000;

function defaultInbox() {
  const base = process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.local/state/autopilot');
  return path.join(base, 'usage-inbox');
}

// Yesterday in UTC: a pack pushed today is normally still within the window when the next pull runs.
function defaultSince() {
  const d = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

function parseArgs(argv) {
  const o = { member: null, dir: null, limit: 50, task: null, since: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) throw new RangeError(`${a} needs a value`); i += 1; return v; };
    if (a === '--member') o.member = next();
    else if (a === '--dir') o.dir = next();
    else if (a === '--task') {
      const v = next();
      if (!TASK_RE.test(v)) throw new RangeError('--task must be a 26-character fleet task id');
      o.task = v;
    } else if (a === '--since') {
      const v = next();
      if (!DATE_RE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw new RangeError('--since must be a YYYY-MM-DD date');
      o.since = v;
    } else if (a === '--limit') {
      const v = next();
      if (!/^[1-9]\d*$/.test(v)) throw new RangeError('--limit must be a positive integer');
      o.limit = Number(v);
    } else if (a === '--json') o.json = true;
    else throw new RangeError(`unknown argument ${a}`);
  }
  return o;
}

// fleet stdout may carry warning lines before and after the payload: take from the first [ or { (whichever comes first)
// to the matching last ] or }, then parse. Returns the parsed value or null.
function extractJson(text) {
  const arr = text.indexOf('[');
  const obj = text.indexOf('{');
  let start; let end;
  if (arr === -1 && obj === -1) return null;
  if (arr === -1 || (obj !== -1 && obj < arr)) { start = obj; end = text.lastIndexOf('}'); }
  else { start = arr; end = text.lastIndexOf(']'); }
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch (_) { return null; }
}

function readMessages(fleetBin, o) {
  const args = ['recent'];
  if (o.member) args.push('--member', o.member);
  args.push('--limit', String(Math.min(o.limit, 50)), '--json'); // fleet recent accepts 1-50 only (exit 64 above that)
  const r = spawnSync(fleetBin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    process.stderr.write(`usage-inbox-pull: fleet recent failed${r.error ? ` (${r.error.message})` : ` (exit ${r.status})`}\n`);
    process.exit(3);
  }
  const parsed = extractJson(String(r.stdout || ''));
  if (parsed === null) {
    process.stderr.write('usage-inbox-pull: fleet recent output did not parse as JSON\n');
    process.exit(3);
  }
  let messages = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.messages) ? parsed.messages : null);
  if (messages === null) {
    process.stderr.write('usage-inbox-pull: fleet recent output carries no messages array\n');
    process.exit(3);
  }
  return messages.map((m) => {
    if (!m || typeof m !== 'object') return '';
    const v = m.content ?? m.text ?? m.message ?? '';
    return typeof v === 'string' ? v : '';
  }).filter(Boolean);
}

// `fleet task show <id> --json`: comments never expire, unlike fleet recent's 50-message window.
// The payload is an object, so it is read from the first { to the last } — a warning line before it (and any
// bracket inside it) stays outside the slice.
function readTaskComments(fleetBin, o) {
  const r = spawnSync(fleetBin, ['task', 'show', o.task, '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    process.stderr.write(`usage-inbox-pull: fleet task show ${o.task} failed${r.error ? ` (${r.error.message})` : ` (exit ${r.status})`}\n`);
    process.exit(3);
  }
  const text = String(r.stdout || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  const parsed = start === -1 || end <= start ? null : (() => { try { return JSON.parse(text.slice(start, end + 1)); } catch (_) { return null; } })();
  if (parsed === null) {
    process.stderr.write(`usage-inbox-pull: fleet task show ${o.task} output did not parse as JSON\n`);
    process.exit(3);
  }
  const task = parsed.task && typeof parsed.task === 'object' ? parsed.task : parsed; // either a bare task or {task:{...}}
  if (!task || !Array.isArray(task.comments)) {
    process.stderr.write(`usage-inbox-pull: fleet task show ${o.task} output carries no comments array\n`);
    process.exit(3);
  }
  // Each comment's text is matched with the same regex as a fleet recent message.
  return task.comments.map((c) => (c && typeof c.text === 'string' ? c.text : '')).filter(Boolean);
}

function main(argv, env) {
  let o;
  try { o = parseArgs(argv); } catch (e) { process.stderr.write(`usage-inbox-pull: ${e.message}\n`); return 2; }
  const fleetBin = env.FLEET_BIN || 'fleet';
  const inbox = o.dir || defaultInbox();
  const since = o.since || defaultSince();
  const source = o.task ? `task comments on ${o.task}` : 'fleet recent';
  const messages = o.task ? readTaskComments(fleetBin, o) : readMessages(fleetBin, o);
  const rows = [];
  const hosts = new Map();
  const summary = { fetched: 0, exists: 0, failed: 0, skipped: 0 };
  let matched = 0;
  for (const text of messages) {
    const hit = MSG_RE.exec(text);
    if (!hit) continue; // not a usage message
    const [, kind, host, date, ref] = hit;
    if (date < since) continue; // older than the window: its pack has already been pulled, or was never wanted
    matched += 1;
    hosts.set(host, (hosts.get(host) || 0) + 1);
    const ref12 = ref.slice(0, 12);
    const base = { host, kind, date, ref12 };
    if (!HOST_RE.test(host) || host === '.' || host === '..') { // '.' and '..' would escape the inbox
      rows.push({ ...base, action: 'skipped', reason: 'bad_host' });
      summary.skipped += 1;
      continue;
    }
    const dest = path.join(inbox, host, `${kind}-${date}-${ref12}.jsonl`);
    if (fs.existsSync(dest)) {
      rows.push({ ...base, action: 'exists', dest });
      summary.exists += 1;
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const f = spawnSync(fleetBin, ['fetch', ref, '--dest', dest], { encoding: 'utf8', timeout: FETCH_TIMEOUT_MS });
    if (f.error || f.status !== 0) {
      const stderrFirst = String(f.stderr || '').split('\n').find((l) => l.trim()) || (f.error ? f.error.message : `fetch exited ${f.status}`);
      rows.push({ ...base, action: 'failed', reason: stderrFirst });
      summary.failed += 1;
      continue;
    }
    rows.push({ ...base, action: 'fetched', dest });
    summary.fetched += 1;
  }
  const hostCounts = [...hosts].map(([h, n]) => `${h}:${n}`).join(',');
  const scannedLine = `scanned=${messages.length} matched=${matched} hosts=${hostCounts}`;
  if (o.json) {
    process.stdout.write(`${JSON.stringify({ inbox, rows, summary, scanned: messages.length, matched, hosts: hostCounts })}\n`);
  } else {
    for (const r of rows) process.stdout.write(`${[r.action, r.host, r.kind, r.date, r.ref12, r.dest || r.reason].join('\t')}\n`);
    process.stdout.write(`summary fetched=${summary.fetched} exists=${summary.exists} failed=${summary.failed} skipped=${summary.skipped}\n`);
    process.stdout.write(`${scannedLine}\n`);
  }
  // Zero packs used to be a silent success: the seat reported "done" while having nothing to report on.
  if (matched === 0) {
    process.stderr.write(`usage-inbox-pull: no usage packs found in ${source} (since ${since})\n`);
    return 2;
  }
  return summary.failed > 0 ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2), process.env);