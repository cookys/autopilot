'use strict';

// src/status/residue.js — the worktree-residue fact the runs watcher publishes (stage-graph plan P7 D3, band `wt N`).
//
//   <live>/runs/<project_key>.residue.json   schema autopilot.residue/1   (project scope)
//   { schema, project_key, at, reapable_worktrees, by_class: { <class>: n }, source: "repo-residue-sweep scan" }
//
// `reapable_worktrees` = worktrees of class clean-integrated + missing-dir, i.e. exactly what `repo-residue-sweep.js reap`
// would remove without --preserve-dir. Dirty / clean-unintegrated / live worktrees are never counted: they are not the
// band's "you can clean this" number. The count restates a scan (git facts, flock); it attests nothing.
//
// Residue auto-reap R4 (evidence/2026-10-09-residue-auto-reap/contract.md): when `<git-common-dir>/autopilot-residue-auto.json`
// (written by `repo-residue-sweep.js reap --auto`, schema autopilot.residue-auto/1) exists, the fact also carries the additive fields
// auto_ran_at / auto_removed_count / auto_archived_count and lends its cached sizes. needs_human_count / needs_human (capped at 20) come
// from the watcher's own scan (`needs_human` in `scan --json`), so they track the repo and do not need the auto run; needs_human_bytes
// is the sum of the sizes known by path (null when none). The band's `wt N` is needs_human_count. The watcher never starts `du`.
//
// The scan (scripts/repo-residue-sweep.js scan --json) can take seconds on a repo with many worktrees, so it is spawned
// ASYNCHRONOUSLY, never on the tick's critical path, at most once per THROTTLE_S per publisher (= per project), and never
// two at once. Every spawn also carries `--deadline-ms SCAN_DEADLINE_MS`: the sweep classifies rows under a soft deadline
// and prints a partial report (`partial: true`, one stderr line) when the repo's git blocks, so a wedged repo bounds the
// run instead of burning a core for ever (Fleet-Task 01M9SEWDGX2VX7PZHN0W8Q1HAW). A partial report is still published
// (fresher than the stale file) but never counts as a successful scan for the fingerprint/max-age gate below: the next
// publish scans again instead of being suppressed by MAX_AGE_S. On any failure (spawn error, non-zero
// exit, unparseable output, timeout) the previous file is left in place
// and one line is logged; the next attempt waits the throttle again. If the main worktree cannot be resolved the publish is skipped the same way
// (scanning the supplied checkout instead would silently change what is counted).

const { cleanGitEnv } = require('./git-env');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// fs-only fingerprint of what decides the residue classes: branch refs, packed-refs, HEAD and each linked worktree's HEAD.
// Never throws: any read problem returns null (= unknown, scan).
function repoFingerprint(commonDir) {
  try {
    const parts = [];
    const stamp = (f) => { try { const st = fs.statSync(f); return `${st.mtimeMs}:${st.size}`; } catch (_e) { return '-'; } };
    const walk = (dir, rel) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
        else parts.push(`${rel}/${e.name}=${stamp(path.join(dir, e.name))}`);
      }
    };
    walk(path.join(commonDir, 'refs'), 'refs');
    parts.push(`packed=${stamp(path.join(commonDir, 'packed-refs'))}`, `HEAD=${stamp(path.join(commonDir, 'HEAD'))}`, `auto=${stamp(path.join(commonDir, AUTO_FILE))}`);
    const wt = path.join(commonDir, 'worktrees');
    if (fs.existsSync(wt)) for (const n of fs.readdirSync(wt)) parts.push(`wt/${n}=${stamp(path.join(wt, n, 'HEAD'))}`);
    return parts.join('|');
  } catch (_e) { return null; }
}

const SCHEMA = 'autopilot.residue/1';
const THROTTLE_S = 60;
// A scan costs 150-275 git execs. After the throttle, a scan is skipped while the repo's refs/worktrees fingerprint is unchanged,
// but never for longer than MAX_AGE_S (dirty/clean state of a worktree is not part of the fingerprint).
const MAX_AGE_S = 900;
const SCAN_TIMEOUT_MS = 45000;
// The sweep's own soft deadline, passed as --deadline-ms on every spawn: it stops classifying further rows
// once spent and prints a partial report, so the child ends before SCAN_TIMEOUT_MS even on a repo whose git blocks.
const SCAN_DEADLINE_MS = 30000;
const MAX_OUT_BYTES = 8 * 1024 * 1024;
const AUTO_SCHEMA = 'autopilot.residue-auto/1';
const AUTO_FILE = 'autopilot-residue-auto.json';
const NEEDS_HUMAN_CAP = 20;
const REAPABLE_CLASSES = ['clean-integrated', 'missing-dir'];
const SWEEP = path.join(__dirname, '..', '..', 'scripts', 'repo-residue-sweep.js');

const isCount = (v) => Number.isInteger(v) && v >= 0;
const textOf = (v) => (typeof v === 'string' && v ? v : null);

// The list a person must act on comes from the watcher's own throttled `scan --json` (so it follows the repo as the person acts
// on it, and exists with residue.auto_reap=false); the auto-run record only lends cached sizes (matched by path) and the auto_* counts.
function validAuto(auto) {
  return auto && typeof auto === 'object' && auto.schema === AUTO_SCHEMA && isCount(auto.needs_human_count) ? auto : null;
}
function cachedSizes(auto) {
  const m = new Map();
  for (const e of Array.isArray(auto.needs_human) ? auto.needs_human : []) {
    if (e && e.kind === 'worktree' && textOf(e.path) && isCount(e.bytes)) m.set(e.path, e.bytes);
  }
  return m;
}

// scan report (+ optional auto record) -> the additive fields. No `needs_human` array in the scan = no needs_human fields.
function autoFields(report, auto) {
  const valid = validAuto(auto);
  const scanList = report && Array.isArray(report.needs_human) ? report.needs_human : null;
  const out = {};
  if (scanList) {
    const sizes = valid ? cachedSizes(valid) : new Map();
    const rows = [];
    let known = 0; let anyKnown = false;
    for (const e of scanList) {
      if (!e || typeof e !== 'object' || (e.kind !== 'worktree' && e.kind !== 'branch' && e.kind !== 'archive-ref')) continue;
      if (e.kind === 'worktree' ? !textOf(e.path) : e.kind === 'branch' ? !textOf(e.branch) : !textOf(e.ref)) continue;
      const bytes = e.kind === 'worktree' && sizes.has(e.path) ? sizes.get(e.path) : null;
      if (bytes !== null) { known += bytes; anyKnown = true; }
      const row = {
        kind: e.kind,
        class: textOf(e.class) || 'unknown',
        age_days: Number.isFinite(e.age_days) ? e.age_days : null,
        bytes,
        reason: textOf(e.reason),
        command: textOf(e.command),
      };
      if (e.kind === 'worktree') row.path = e.path; else if (e.kind === 'branch') row.branch = e.branch; else row.ref = e.ref;
      if (textOf(e.tip)) row.tip = e.tip;
      rows.push(row);
    }
    out.needs_human_count = rows.length;
    out.needs_human_bytes = anyKnown ? known : null;
    out.needs_human = rows.slice(0, NEEDS_HUMAN_CAP);
  }
  if (valid) {
    out.auto_ran_at = textOf(valid.ran_at);
    out.auto_removed_count = Array.isArray(valid.removed) ? valid.removed.length : 0;
    out.auto_archived_count = Array.isArray(valid.archived) ? valid.archived.length : 0;
  }
  return out;
}

function buildResidueFact({ key, report, atMs, auto = null }) {
  const byClass = {};
  for (const w of Array.isArray(report && report.worktrees) ? report.worktrees : []) {
    if (w && typeof w.class === 'string') byClass[w.class] = (byClass[w.class] || 0) + 1;
  }
  return {
    schema: SCHEMA,
    project_key: key,
    at: new Date(atMs).toISOString(),
    reapable_worktrees: REAPABLE_CLASSES.reduce((n, c) => n + (byClass[c] || 0), 0),
    by_class: byClass,
    source: 'repo-residue-sweep scan',
    ...autoFields(report, auto),
  };
}

// Run one child to completion, output capped, hard timeout. Never rejects: -> { code, out, err, error }.
function capture(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let settled = false;
    let child;
    const done = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, err, error });
    };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_e) { /* gone */ } done(null, new Error('timeout')); }, timeoutMs);
    timer.unref();
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(process.env) });
    } catch (e) { done(null, e); return; }
    child.stdout.on('data', (d) => { if (out.length < MAX_OUT_BYTES) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 4096) err += d; });
    child.on('error', (e) => done(null, e));
    child.on('close', (code) => done(code, null));
  });
}

// The sweep excludes the checkout it is pointed at, so it must be pointed at the MAIN worktree (git lists it first): scanned
// from a linked worktree it would count the main checkout as `clean-integrated` and inflate the reapable count by one.
// Returns { main, why }: main is the path or null, why says how it failed (timeout vs exit code vs spawn error, stderr cut to 200 chars).
async function mainWorktreeOf(repo) {
  const r = await capture('git', ['-C', repo, 'worktree', 'list', '--porcelain'], 10000);
  if (r.error || r.code !== 0) return { main: null, why: failureWhy(r) };
  const first = String(r.out).split('\n').find((l) => l.startsWith('worktree '));
  return first ? { main: first.slice('worktree '.length), why: null } : { main: null, why: 'no worktree line in the output' };
}

// One short phrase for a failed capture(): a timeout and a non-zero exit used to share one message.
function failureWhy(r) {
  const tail = r.err ? `: ${String(r.err).trim().split('\n')[0].slice(0, 200)}` : '';
  if (r.error) return r.error.message === 'timeout' ? 'timeout' : `error ${r.error.code || r.error.message}${tail}`;
  return `rc=${r.code}${tail}`;
}

// The auto-run record sits in the repo's git common dir; read it (never throws) -> object or null.
async function commonDirOf(main) {
  const r = await capture('git', ['-C', main, 'rev-parse', '--path-format=absolute', '--git-common-dir'], 10000);
  if (r.error || r.code !== 0) return null;
  return String(r.out).trim() || null;
}

function readAutoRecord(common) {
  if (!common) return null;
  try { return JSON.parse(fs.readFileSync(path.join(common, AUTO_FILE), 'utf8')); } catch (_e) { return null; }
}

// `repo` is a directory or a function returning one (the watcher passes a function: its repository root can change).
function createResiduePublisher({ runsDir, key, repo, writeAtomic, log = () => {}, now = Date.now, sweep = SWEEP, nodeBin = process.execPath, throttleS = THROTTLE_S, maxAgeS = MAX_AGE_S, scanDeadlineMs = SCAN_DEADLINE_MS }) {
  const file = path.join(runsDir, `${key}.residue.json`);
  let lastStartMs = null;
  let inflight = null; // Promise while a scan runs
  let lastMain = null; // the main worktree the last successful scan was for
  let lastCommon = null; // git common dir of the last scanned main worktree
  let lastPrint = null; // its fingerprint at the last successful scan
  let lastScanOkMs = null;
  let lastMainWhy = null; // the last logged reason the main worktree could not be resolved: log again only when it changes

  let lastScanWhy = null; // same for a scan that ran and failed: a repeating failure is one line, a changed reason is a new line, a success resets
  function scanFailed(why) {
    if (why !== lastScanWhy) log(`${why}; keeping the previous file`);
    lastScanWhy = why;
    return false;
  }

  function finish(r, auto) {
    if (r.error || r.code !== 0) return scanFailed(`residue scan failed (${failureWhy(r)})`);
    let report;
    try { report = JSON.parse(r.out); } catch (e) { return scanFailed(`residue scan output unparseable (${e.message})`); }
    if (!report || !Array.isArray(report.worktrees)) return scanFailed('residue scan output has no worktrees[]');
    if (!fs.existsSync(runsDir)) return false; // the live dir vanished while the scan ran (teardown): do not recreate it
    try { writeAtomic(file, `${JSON.stringify(buildResidueFact({ key, report, atMs: now(), auto }), null, 2)}\n`); lastScanWhy = null; return true; } catch (e) { return scanFailed(`residue write failed: ${e.message}`); }
  }

  // A partial report (the sweep's soft deadline passed mid-scan: `partial: true`) is publishable — the
  // file it writes is better than the stale one — but it is NOT a complete scan: the caller must not
  // record it as a success, or the fingerprint+max-age gate below would suppress the retry that is
  // supposed to produce the full report. It also DISARMS the gate: the previous success's timestamp
  // must not keep suppressing a retry while the file holds this partial report (the fingerprint is
  // fs-only, so a dirty/clean change back to the previous repo state would not change it).
  // Returns { published, complete }.
  function finishPartial(r, auto) {
    const ok = finish(r, auto);
    let partial = false;
    if (ok) { try { partial = JSON.parse(r.out).partial === true; } catch (_e) { partial = false; } }
    if (ok && partial) lastScanOkMs = null;
    return { published: ok, complete: ok && !partial };
  }

  // Returns the in-flight Promise when a scan was started (tests await it), else null. Never throws, never blocks.
  function publish({ nowMs }) {
    if (inflight) return null; // never two at once
    if (lastStartMs !== null && nowMs - lastStartMs < throttleS * 1000) return null;
    lastStartMs = nowMs;
    inflight = (async () => {
      try {
        const repoDir = typeof repo === 'function' ? repo() : repo;
        const { main, why } = await mainWorktreeOf(repoDir);
        if (main === null) {
          if (why !== lastMainWhy) log(`residue: cannot resolve the main worktree (git -C ${repoDir} worktree list: ${why}); keeping the previous file`);
          lastMainWhy = why;
          return false;
        }
        lastMainWhy = null;
        const print = lastCommon ? repoFingerprint(lastCommon) : null;
        if (print !== null && main === lastMain && print === lastPrint && lastScanOkMs !== null && nowMs - lastScanOkMs < maxAgeS * 1000) return false; // nothing changed: no scan
        const common = await commonDirOf(main);
        const printBefore = common ? repoFingerprint(common) : null;
        const scanned = await capture(nodeBin, [sweep, 'scan', '--repo', main, '--json', '--deadline-ms', String(scanDeadlineMs)], SCAN_TIMEOUT_MS);
        const res = finishPartial(scanned, readAutoRecord(common));
        if (res.complete) { lastScanOkMs = nowMs; lastMain = main; lastCommon = common; lastPrint = printBefore; } // a partial report published but does not arm the max-age/fingerprint gate: the retry still scans
        return res.published;
      } catch (e) { log(`residue publish failed: ${e.message}`); return false; } finally { inflight = null; }
    })();
    return inflight;
  }

  return { publish, file };
}

module.exports = { failureWhy, SCHEMA, AUTO_SCHEMA, AUTO_FILE, NEEDS_HUMAN_CAP, autoFields, THROTTLE_S, REAPABLE_CLASSES, buildResidueFact, createResiduePublisher };
