#!/usr/bin/env node
'use strict';
// gate-time-watch.js — opens one fleet task when the merge gate gets too slow, so the slowest tests get cut.
//
// Usage: node scripts/gate-time-watch.js [--selftest | --review-list]   (--review-list prints the complete delete / put-back lists, no side effects)
//
// Reads gate-runs.tsv (`<utc iso> TAB <wall_s> TAB <fast|full|selective> TAB <head sha or ->`, written by
// affected-suites.js --run), test-durations.tsv (`rel TAB seconds`) and test-reds.tsv (`<utc iso> TAB <path> TAB
// <fail|timeout> TAB <sha>`), all in the directory of AUTOPILOT_TEST_DURATIONS_FILE (default
// ${XDG_CACHE_HOME:-~/.cache}/autopilot/test-durations.tsv).
// Trigger: over the last 20 gate runs (kind `fast` only: the pre-merge gate; `full`/`selective` rows are post-merge
// whole-suite runs and never count), p50 > 300 s or any run > 600 s.
// Deletion candidates: a suite above 10 s with no fail/timeout row in test-reds.tsv in the last 14 days.
// On trigger it opens a task titled "gate 超時：砍測試" with the 10 slowest suites and the candidates, unless an open
// task with that title already exists (`fleet tasks --mine --json`).
// Second duty (PM ruling 2026-12-06): suites recorded above 10 s run only post-merge (affected-suites --fast cap). From
// AUTOPILOT_GATE_REVIEW_AT (default 2026-12-17T00:00:00Z) on, it opens ONE task "移出 gate 的測試：14 天判定" listing
// which of them to delete (no fail/timeout in 14 days) and which to put back (failed at least once); a marker file
// gate-14d-review-opened beside the durations file keeps it from opening twice.
// Seams: AUTOPILOT_GATE_WATCH_OPEN_CMD (sh -c; title is $1, body on stdin; default: `fleet task open` then `fleet task comment`),
// AUTOPILOT_GATE_WATCH_LIST_CMD (sh -c; prints the JSON array of my tasks; default `fleet tasks --mine --json`).
// Exit: 0 not triggered, or triggered and opened or already open; 3 task state unknown (listing failed) or open failed; 2 usage.
// Contract: this header; test scripts/gate-time-watch.test.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TITLE = 'gate 超時：砍測試';
const REVIEW_TITLE = '移出 gate 的測試：14 天判定';
const REVIEW_AT = '2026-12-17T00:00:00Z';
const P50_LIMIT_S = 300;
const MAX_LIMIT_S = 600;
const SUITE_MIN_S = 10;
const RED_DAYS = 14;
const WINDOW = 20;
const CLOSED = new Set(['done', 'cancelled', 'canceled', 'failed', 'declined', 'accepted', 'merged', 'rejected']);

function dir() {
  const f = process.env.AUTOPILOT_TEST_DURATIONS_FILE || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'autopilot', 'test-durations.tsv');
  return { durations: f, dir: path.dirname(f) };
}

function rows(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t')); } catch { return []; }
}

function redSet(d, nowMs) {
  const cutoff = nowMs - RED_DAYS * 86400000;
  const red = new Set();
  for (const r of rows(path.join(d.dir, 'test-reds.tsv'))) {
    const t = Date.parse(r[0]);
    if (Number.isFinite(t) && t >= cutoff && (r[2] === 'fail' || r[2] === 'timeout')) red.add(r[1]);
  }
  return red;
}

// Suites above the gate cap split by the 14-day red record: never failed -> delete, failed -> back into the gate.
function reviewSplit(d, nowMs) {
  const red = redSet(d, nowMs);
  const slow = rows(d.durations).map((r) => ({ path: r[0], s: Number(r[1]) })).filter((r) => r.path && r.s > SUITE_MIN_S);
  const by = (a, b) => b.s - a.s || (a.path < b.path ? -1 : 1);
  return { del: slow.filter((r) => !red.has(r.path)).sort(by), back: slow.filter((r) => red.has(r.path)).sort(by) };
}

function reviewBody(sp, cap = 3500) {
  const out = [`移出 gate（單項 > ${SUITE_MIN_S}s，只在合併後全量跑）的測試，依近 ${RED_DAYS} 天紅燈紀錄判定。`, '', `刪除（${sp.del.length} 項，沒抓到過問題）：`];
  for (const r of sp.del) out.push(`${r.path} ${r.s}s`);
  out.push('', `放回 gate（${sp.back.length} 項，抓到過問題）：`);
  for (const r of sp.back) out.push(`${r.path} ${r.s}s`);
  let text = out.join('\n');
  if (Buffer.byteLength(text) > cap) text = Buffer.from(text).subarray(0, cap).toString('utf8') + '\n…（截斷，完整清單用 node scripts/gate-time-watch.js --review-list）';
  return text;
}

function analyze(d, nowMs) {
  const runs = rows(path.join(d.dir, 'gate-runs.tsv')).filter((r) => r[2] === 'fast').map((r) => Number(r[1])).filter((n) => Number.isFinite(n)).slice(-WINDOW);
  if (!runs.length) return { triggered: false };
  const sorted = runs.slice().sort((a, b) => a - b);
  const p50 = sorted[Math.floor((sorted.length - 1) / 2)];
  const max = sorted[sorted.length - 1];
  const triggered = p50 > P50_LIMIT_S || max > MAX_LIMIT_S;
  if (!triggered) return { triggered, p50, max };
  const durs = rows(d.durations).map((r) => ({ path: r[0], s: Number(r[1]) })).filter((r) => r.path && Number.isFinite(r.s));
  const red = redSet(d, nowMs);
  const slowest = durs.slice().sort((a, b) => b.s - a.s || (a.path < b.path ? -1 : 1)).slice(0, 10);
  const candidates = durs.filter((r) => r.s > SUITE_MIN_S && !red.has(r.path)).sort((a, b) => b.s - a.s || (a.path < b.path ? -1 : 1));
  return { triggered, p50, max, slowest, candidates };
}

function body(a) {
  const out = [`gate 近 ${WINDOW} 次：p50 ${a.p50}s（上限 ${P50_LIMIT_S}s），最大 ${a.max}s（上限 ${MAX_LIMIT_S}s）。收到當輪就砍。`, '', '最慢 10 項：'];
  for (const r of a.slowest) out.push(`${r.path} ${r.s}s`);
  out.push('', `刪除候選（單項 > ${SUITE_MIN_S}s 且 ${RED_DAYS} 天內沒失敗過）：`);
  for (const r of a.candidates) out.push(`${r.path} ${r.s}s`);
  if (!a.candidates.length) out.push('（無）');
  let text = out.join('\n');
  if (Buffer.byteLength(text) > 3500) text = Buffer.from(text).subarray(0, 3500).toString('utf8') + '\n…（截斷）';
  return text;
}

const SPAWN = { encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024 };
const MARKER = '最慢 10 項：';

function sh(cmd, args, input) {
  return spawnSync('sh', ['-c', cmd, 'sh', ...args], { input, ...SPAWN });
}

function listMine() {
  const c = process.env.AUTOPILOT_GATE_WATCH_LIST_CMD;
  const r = c ? sh(c, []) : spawnSync('fleet', ['tasks', '--mine', '--json'], { encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status === 3 || r.status === 4 || r.status !== 0) return null; // exit 3/4 = truncated or failed read: unknown, never an empty list
  try { const j = JSON.parse(r.stdout); return Array.isArray(j) ? j : null; } catch { return null; }
}

// -> true only when a task with the title exists AND carries the body (slowest + candidates).
function commentBody(id, text) {
  const r = spawnSync('fleet', ['task', 'comment', id, text], { encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
  return !r.error && r.status === 0;
}

function hasBody(id, marker = MARKER) {
  const r = spawnSync('fleet', ['task', 'show', id, '--json'], { encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null; // unknown
  try { return (JSON.parse(r.stdout).comments || []).some((c) => c && String(c.text || '').includes(marker)); } catch { return null; }
}

function openTask(text, title = TITLE) {
  const c = process.env.AUTOPILOT_GATE_WATCH_OPEN_CMD;
  if (c) return sh(c, [title], text).status === 0;
  const o = spawnSync('fleet', ['task', 'open', title, '--kind', 'ops'], { encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
  if (o.error || o.status !== 0) return false;
  const id = (o.stdout.match(/\b[0-9A-Z]{26}\b/) || [])[0];
  return !!id && commentBody(id, text);
}

const REVIEW_MARKER = '刪除（';

// Opens the one-off 14-day review task. An existing task with the title (any state) is reused: its missing body is
// attached, then the marker is written; nothing is created twice. Exit 3 on unknown state or a failed step.
function reviewDueStep() {
  const now = Date.now();
  if (now < Date.parse(process.env.AUTOPILOT_GATE_REVIEW_AT || REVIEW_AT)) return 0;
  const d = dir();
  const marker = path.join(d.dir, 'gate-14d-review-opened');
  if (fs.existsSync(marker)) return 0;
  const writeMarker = () => {
    try { fs.writeFileSync(marker, new Date(now).toISOString() + '\n'); return true; } catch (e) { process.stderr.write(`gate-time-watch: could not write ${marker}: ${e.message}\n`); return false; }
  };
  const text = reviewBody(reviewSplit(d, now));
  const mine = listMine();
  if (!mine) { process.stderr.write('gate-time-watch: task state unknown (could not list my tasks); review task not opened\n'); return 3; }
  const existing = mine.find((t) => t && t.title === REVIEW_TITLE);
  if (existing) {
    if (!process.env.AUTOPILOT_GATE_WATCH_OPEN_CMD && !CLOSED.has(existing.state)) {
      const has = hasBody(existing.task_id, REVIEW_MARKER);
      if (has === null) { process.stderr.write('gate-time-watch: could not read the review task; body unknown\n'); return 3; }
      if (!has && !commentBody(existing.task_id, text)) { process.stderr.write('gate-time-watch: attaching the review body failed\n'); return 3; }
    }
    return writeMarker() ? 0 : 3;
  }
  if (!openTask(text, REVIEW_TITLE)) { process.stderr.write('gate-time-watch: opening the 14-day review task failed\n'); return 3; }
  process.stdout.write(`gate-time-watch: opened "${REVIEW_TITLE}"\n`);
  return writeMarker() ? 0 : 3;
}

function main(argv) {
  if (argv.length && argv[0] !== '--selftest' && argv[0] !== '--review-list') { process.stderr.write('usage: gate-time-watch.js [--selftest | --review-list]\n'); return 2; }
  if (argv[0] === '--selftest') {
    const r = spawnSync(process.execPath, ['--test', path.join(__dirname, 'gate-time-watch.test.js')], { stdio: 'inherit' });
    return r.status === 0 ? 0 : 1;
  }
  if (argv[0] === '--review-list') { process.stdout.write(reviewBody(reviewSplit(dir(), Date.now()), Infinity) + '\n'); return 0; }
  const rv = reviewDueStep();
  const tv = timeoutStep();
  return rv || tv;
}

function timeoutStep() {
  const a = analyze(dir(), Date.now());
  if (!a.triggered) return 0;
  const mine = listMine();
  if (!mine) { process.stderr.write('gate-time-watch: task state unknown (could not list my tasks); not opening\n'); return 3; }
  const open = mine.find((t) => t && t.title === TITLE && !CLOSED.has(t.state));
  if (open) {
    if (process.env.AUTOPILOT_GATE_WATCH_OPEN_CMD) return 0;
    // a title-only task from an earlier failed comment must still get its body
    const has = hasBody(open.task_id);
    if (has === null) { process.stderr.write('gate-time-watch: could not read the open task; body unknown\n'); return 3; }
    if (has) return 0;
    if (!commentBody(open.task_id, body(a))) { process.stderr.write('gate-time-watch: attaching the body failed\n'); return 3; }
    return 0;
  }
  if (!openTask(body(a))) { process.stderr.write('gate-time-watch: opening the task failed\n'); return 3; }
  process.stdout.write(`gate-time-watch: opened "${TITLE}" (p50 ${a.p50}s, max ${a.max}s)\n`);
  return 0;
}

module.exports = { analyze, body, TITLE };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
