#!/usr/bin/env bash
# Count tickets with overlapping implementer run intervals in the last N hours.
# Reads the dispatch-status manifest directory; AUTOPILOT_DISPATCH_RUNS_DIR overrides it.
set -euo pipefail
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node - "$SELF_DIR" "$@" <<'NODE'
'use strict';
const fs = require('fs');
const path = require('path');
const root = process.argv[2], args = process.argv.slice(3);
let hours = 2;
if (args.length) {
  if (args.length !== 2 || args[0] !== '--hours' || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(args[1]) || !(Number(args[1]) > 0)) {
    console.error('usage: ticket-dup-runs.sh [--hours 2]'); process.exit(2);
  }
  hours = Number(args[1]);
}
const dir = require(path.join(root, 'lib/runtime-paths.js')).runsDir(process.env);
const now = Date.now(), cutoff = now - hours * 3600000, tickets = new Map();
let files;
try { files = fs.readdirSync(dir); } catch (e) {
  if (e.code === 'ENOENT') { console.log(0); process.exit(0); }
  console.error(`ticket-dup-runs: ${e.message}`); process.exit(1);
}
function time(epoch, iso) {
  if (typeof epoch === 'number' && Number.isFinite(epoch)) return epoch * 1000;
  const parsed = Date.parse(iso || ''); return Number.isFinite(parsed) ? parsed : null;
}
for (const file of files) {
  if (!file.endsWith('.manifest.json')) continue;
  let m;
  try { m = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { continue; }
  if (!m || m.role !== 'implementer' || m.fleet_readonly || /review|readback/i.test(String(m.brief_header?.role || m.dispatch_rail || m.rail || ''))) continue;
  let task = m.fleet_task;
  if (!task && m.log_path) {
    try { task = fs.readFileSync(m.log_path, 'utf8').match(/\bFleet-Task:\s*([0-9A-HJKMNP-TV-Z]{26})\b/i)?.[1]; } catch {}
  }
  if (typeof task !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(task)) continue;
  const start = time(m.started_epoch, m.started_at);
  let end = time(m.ended_epoch, m.ended_at);
  if (start === null) continue;
  if (end === null) {
    try { if (!Number.isInteger(m.pid) || m.pid <= 0) throw new Error('no pid'); process.kill(m.pid, 0); end = now; }
    catch { try { end = fs.statSync(m.log_path).mtimeMs; } catch { continue; } }
  }
  // A zero-duration run (end <= start) is not an interval: an end equal to start must not
  // survive filtering and then be counted as a nested duplicate of the run around it.
  if (end <= start || end <= cutoff || start >= now) continue;
  const intervals = tickets.get(task) || [];
  intervals.push([Math.max(start, cutoff), Math.min(end, now)]); tickets.set(task, intervals);
}
let count = 0;
for (const intervals of tickets.values()) {
  intervals.sort((a, b) => a[0] - b[0]);
  let end = -Infinity;
  for (const [start, finish] of intervals) {
    if (start < end) { count++; break; }
    end = Math.max(end, finish);
  }
}
console.log(count);
NODE
