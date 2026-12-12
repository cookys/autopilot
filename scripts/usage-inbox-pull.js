#!/usr/bin/env node
'use strict';
// usage-inbox-pull.js — pull daily usage blobs from the fleet inbox into $HOME/.local/state/autopilot/usage-inbox/<host>/.
//
//   node scripts/usage-inbox-pull.js [--member <seat>] [--dir <inbox>] [--limit <n, capped at 50: fleet recent's maximum>] [--json]
//
// Reads `fleet recent` (--member/--limit, --json), matches every message against
// `^(dispatch-usage|usage-rows) <host> <YYYY-MM-DD> ref=<sha256>` (the two kinds dispatch-usage-push.sh sends), and for each ref
// fetches it into <inbox>/<host>/<kind>-<date>-<ref12>.jsonl. An existing file is skipped (idempotent re-runs); hosts outside
// [A-Za-z0-9._-]+ are skipped as bad_host. usage-daily-report.js reads this directory by default.
// stdout/stderr: default one line per ref (action, host, kind, date, ref12, dest or reason), last line
// `summary fetched=<n> exists=<n> failed=<n> skipped=<n>`; --json prints one {inbox, rows, summary} object.
// Only reads `fleet recent` (and `fleet fetch` into the inbox); only writes under the inbox directory.
// Exit: 0 ok; 1 some fetch failed; 2 bad arguments; 3 fleet recent failed or its output did not parse.
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MSG_RE = /^(dispatch-usage|usage-rows) (\S+) (\d{4}-\d{2}-\d{2}) ref=([0-9a-f]{64})\b/m;
const HOST_RE = /^[A-Za-z0-9._-]+$/;
const FETCH_TIMEOUT_MS = 60000;

function defaultInbox() {
  const base = process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.local/state/autopilot');
  return path.join(base, 'usage-inbox');
}

function parseArgs(argv) {
  const o = { member: null, dir: null, limit: 50, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) throw new RangeError(`${a} needs a value`); i += 1; return v; };
    if (a === '--member') o.member = next();
    else if (a === '--dir') o.dir = next();
    else if (a === '--limit') {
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

function main(argv, env) {
  let o;
  try { o = parseArgs(argv); } catch (e) { process.stderr.write(`usage-inbox-pull: ${e.message}\n`); return 2; }
  const fleetBin = env.FLEET_BIN || 'fleet';
  const inbox = o.dir || defaultInbox();
  const messages = readMessages(fleetBin, o);
  const rows = [];
  const summary = { fetched: 0, exists: 0, failed: 0, skipped: 0 };
  for (const text of messages) {
    const hit = MSG_RE.exec(text);
    if (!hit) continue; // not a usage message
    const [, kind, host, date, ref] = hit;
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
  if (o.json) {
    process.stdout.write(`${JSON.stringify({ inbox, rows, summary })}\n`);
  } else {
    for (const r of rows) process.stdout.write(`${[r.action, r.host, r.kind, r.date, r.ref12, r.dest || r.reason].join('\t')}\n`);
    process.stdout.write(`summary fetched=${summary.fetched} exists=${summary.exists} failed=${summary.failed} skipped=${summary.skipped}\n`);
  }
  return summary.failed > 0 ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2), process.env);