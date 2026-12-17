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
// two at once. A scan result is shared across seats through <git-common-dir>/autopilot-residue-scan.json: a publisher
// whose fingerprint matches an entry younger than MAX_AGE_S publishes from that cache instead of spawning. The
// re-check and the scan for a fingerprint with no fresh cache entry run under the cache file's flock, so seats that
// reach the same change together serialise: one spawns, the waiters publish from the entry it left behind (cpu4 S1,
// Fleet-Task 01MA2NT7CXBBXXWECXJG2EMNA3). Every spawn also carries `--deadline-ms SCAN_DEADLINE_MS`: the sweep classifies rows under a soft deadline
// and prints a partial report (`partial: true`, one stderr line) when the repo's git blocks, so a wedged repo bounds the
// run instead of burning a core for ever (Fleet-Task 01M9SEWDGX2VX7PZHN0W8Q1HAW). A partial report is still published
// (fresher than the stale file) but is never cached and never counts as a successful scan: the next
// publish scans again instead of being suppressed by the cache TTL. On any failure (spawn error, non-zero
// exit, unparseable output, timeout) the previous file is left in place
// and one line is logged; the next attempt waits the throttle again. If the main worktree cannot be resolved the publish is skipped the same way
// (scanning the supplied checkout instead would silently change what is counted).

const { cleanGitEnv } = require('./git-env');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// fs-only fingerprint of what decides the residue classes: branch refs, packed-refs, HEAD and each linked worktree's HEAD.
// Never throws: any read problem returns null (= unknown, scan).
// autopilot-residue-auto.json is deliberately NOT a key: that file is written by `repo-residue-sweep.js reap --auto`
// (hooks/residue-auto-reap.js and the rail closeout), which only rewrites it on its own 24 h cadence. Its mtime has no
// causal link to the scan's classification output (worktree/branch classes come from refs, HEAD and worktree HEADs),
// so keeping it in the key only invalidates the fingerprint for no reason (Fleet-Task 01MA2NT7CXBBXXWECXJG2EMNA3, cpu4 §1.5).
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
    parts.push(`packed=${stamp(path.join(commonDir, 'packed-refs'))}`, `HEAD=${stamp(path.join(commonDir, 'HEAD'))}`);
    const wt = path.join(commonDir, 'worktrees');
    if (fs.existsSync(wt)) for (const n of fs.readdirSync(wt)) parts.push(`wt/${n}=${stamp(path.join(wt, n, 'HEAD'))}`);
    return parts.join('|');
  } catch (_e) { return null; }
}

const SCHEMA = 'autopilot.residue/1';
const THROTTLE_S = 60;
// A scan costs 150-275 git execs. After the throttle, a scan is skipped while the repo's refs/worktrees fingerprint is unchanged,
// but never for longer than MAX_AGE_S (dirty/clean state of a worktree is not part of the fingerprint). 600 s is also the
// shared-cache TTL: a fingerprint-unchanged repo is scanned at most once per 10 minutes across ALL seats' publishers
// (Fleet-Task 01MA2NT7CXBBXXWECXJG2EMNA3, cpu4 §1.5 S1).
const MAX_AGE_S = 600;
const SCAN_TIMEOUT_MS = 45000;
// The sweep's own soft deadline, passed as --deadline-ms on every spawn: it stops classifying further rows
// once spent and prints a partial report, so the child ends before SCAN_TIMEOUT_MS even on a repo whose git blocks.
const SCAN_DEADLINE_MS = 30000;
const MAX_OUT_BYTES = 8 * 1024 * 1024;
const AUTO_SCHEMA = 'autopilot.residue-auto/1';
const AUTO_FILE = 'autopilot-residue-auto.json';
// Cross-seat shared scan cache in the repo's git common dir (visible to every seat's watcher on this repo):
// { schema, fingerprint, scanned_at, report } where report is the full `scan --json` body. A publisher whose
// fingerprint matches and whose entry is younger than MAX_AGE_S publishes from the cache instead of spawning.
// Written atomically (tmp + rename) under flock so two publishers racing a fingerprint change do not double-spawn.
const SCAN_CACHE_SCHEMA = 'autopilot.residue-scan-cache/1';
const SCAN_CACHE_FILE = 'autopilot-residue-scan.json';
// How long a publisher that must scan waits for another seat's lock before degrading. The holder runs a sweep
// whose soft deadline is SCAN_DEADLINE_MS and whose hard bound is SCAN_TIMEOUT_MS; a waiter that cannot get in
// within this window does not queue behind a wedged seat, it scans itself (worst case: two scans, the CPU cost
// this cache exists to avoid — never wrong numbers, every reader re-checks the entry before serving it).
const SCAN_LOCK_WAIT_MS = 35000;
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

// ---- cross-seat shared scan cache (Fleet-Task 01MA2NT7CXBBXXWECXJG2EMNA3, cpu4 §1.5 S1) --------------------------------
// The cache lives in the git common dir so every seat's publisher on this repo sees the same file. Fail-closed:
// anything unreadable, foreign-schema, fingerprint-mismatched, stale or malformed reads as "no usable cache" and the
// caller scans. A scan that fails or exits non-zero never touches the cache, so a bad spawn cannot poison it.

function scanCachePath(common) {
  return common ? path.join(common, SCAN_CACHE_FILE) : null;
}

// -> { fingerprint, scanned_at, report } | null. `report` must be a scan body this module would accept (worktrees[]),
// so a corrupt or old-format file can never feed wrong numbers to the panel.
function readScanCache(common, fingerprint, maxAgeMs, nowMs) {
  const p = scanCachePath(common);
  if (!p) return null;
  let doc;
  try { doc = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_e) { return null; }
  if (!doc || typeof doc !== 'object' || doc.schema !== SCAN_CACHE_SCHEMA) return null;
  if (typeof doc.fingerprint !== 'string' || doc.fingerprint !== fingerprint) return null;
  if (typeof doc.scanned_at !== 'number' || !Number.isFinite(doc.scanned_at)) return null;
  if (nowMs - doc.scanned_at >= maxAgeMs) return null; // stale (or a clock that moved backwards): scan
  if (!doc.report || typeof doc.report !== 'object' || !Array.isArray(doc.report.worktrees)) return null;
  return doc;
}

// Atomic write: tmp file in the same dir, then rename. Best-effort: a failure here must not fail the publish
// (the fact file was already written); the next publisher simply scans again.
function writeScanCache(common, fingerprint, scannedAtMs, report) {
  const p = scanCachePath(common);
  if (!p) return false;
  const tmp = `${p}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ schema: SCAN_CACHE_SCHEMA, fingerprint, scanned_at: scannedAtMs, report })}\n`);
    fs.renameSync(tmp, p);
    return true;
  } catch (_e) {
    try { fs.unlinkSync(tmp); } catch (_cleanup) { /* best effort */ }
    return false;
  }
}

// Run `flock -w <s> <lockfile> node -e <program> <args...>` and await its exit. -> Promise<{ code, out } | null>
// (null = flock could not run: unavailable binary or spawn error, or the wait was killed; the caller then works
// without the lock). Async on purpose: the lock child may run a whole scan, and publish() must never block the
// watcher's loop — the same "never on the tick's critical path" rule the scan itself follows.
function runUnderFlock(lockPath, program, args, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    let child;
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_e) { /* gone */ } done(null); }, timeoutMs + 10000);
    timer.unref();
    try {
      child = spawn('flock', ['-w', String(Math.round(timeoutMs / 1000)), lockPath, process.execPath, '-e', program, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(process.env),
      });
    } catch (_e) { done(null); return; }
    child.stdout.on('data', (d) => { if (out.length < MAX_OUT_BYTES) out += d; });
    child.on('error', () => done(null));
    child.on('close', (code) => done({ code, out }));
  });
}

// The whole scan window runs under the flock on the cache file (one `flock -w` per publisher that has to scan):
//   1. re-check the cache — another seat may have scanned this fingerprint while we waited for the lock;
//   2. print the cached report body when it is fresh ("cache" mode, the waiter then publishes it, no spawn);
//   3. otherwise run the sweep ourselves. A COMPLETE report is cached atomically (tmp + rename) and printed on
//      stdout (the parent publishes it). A PARTIAL report (the sweep's soft deadline passed: `partial: true`) is
//      still printed — the parent publishes it, fresher than the stale file — but NEVER written to the cache:
//      a partial that reached the shared entry would suppress the retry for every seat until the TTL.
// The lock is released by process exit, so a killed sweep cannot wedge the other seats. The program runs via
// `node -e` as its own process: it must require fs and child_process itself (no path assumption).
const SCAN_LOCK_PROGRAM = `
const fs = require('fs');
const { spawn } = require('child_process');
function done(r) { process.exitCode = r.code === null ? 1 : r.code; }
try {
  const [file, mode, fingerprint, maxAgeMs, nowMs, nodeBin, sweep, repo, deadlineMs, timeoutMs] = process.argv.slice(1);
  const readFresh = () => {
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (doc && doc.schema === 'autopilot.residue-scan-cache/1' && doc.fingerprint === fingerprint
          && doc.report && Array.isArray(doc.report.worktrees)
          && typeof doc.scanned_at === 'number' && Number.isFinite(doc.scanned_at)
          && Number(nowMs) - doc.scanned_at < Number(maxAgeMs)) return doc;
    } catch (_e) { /* absent or corrupt: no usable entry */ }
    return null;
  };
  if (mode === 'cache') {
    const fresh = readFresh();
    if (fresh) process.stdout.write(JSON.stringify(fresh.report));
    process.exit(0);
  }
  const fresh = readFresh();
  if (fresh) { done({ code: 0 }); process.exit(0); }
  let out = '';
  let settled = false;
  const child = spawn(nodeBin, [sweep, 'scan', '--repo', repo, '--json', '--deadline-ms', deadlineMs], { stdio: ['ignore', 'pipe', 'pipe'] });
  const fail = (r) => { if (!settled) { settled = true; clearTimeout(timer); try { child.kill('SIGKILL'); } catch (_e) { /* gone */ } done(r); } };
  const timer = setTimeout(() => fail({ code: null }), Number(timeoutMs));
  timer.unref();
  child.stdout.on('data', (d) => { if (out.length < 8 * 1024 * 1024) out += d; });
  child.on('error', (e) => fail({ code: 1, err: 'spawn error ' + e.message }));
  child.on('close', (code) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (code !== 0) { done({ code, err: 'sweep exited ' + code }); return; }
    let report;
    try { report = JSON.parse(out); } catch (_e) { done({ code: 1, err: 'sweep output unparseable' }); return; }
    if (!report || !Array.isArray(report.worktrees)) { done({ code: 1, err: 'sweep output has no worktrees[]' }); return; }
    if (report.partial !== true) {
      try {
        const tmp = file + '.tmp-' + process.pid;
        fs.writeFileSync(tmp, JSON.stringify({ schema: 'autopilot.residue-scan-cache/1', fingerprint, scanned_at: Number(nowMs), report }) + '\\n');
        fs.renameSync(tmp, file);
      } catch (_e) { /* the cache is best-effort; the report is on stdout and gets published */ }
    }
    process.stdout.write(out);
    done({ code: 0 });
  });
} catch (e) { try { process.stderr.write(String((e && e.message) || e)); } catch (_e2) { /* gone */ } process.exit(1); }
`;

// `repo` is a directory or a function returning one (the watcher passes a function: its repository root can change).
function createResiduePublisher({ runsDir, key, repo, writeAtomic, log = () => {}, now = Date.now, sweep = SWEEP, nodeBin = process.execPath, throttleS = THROTTLE_S, maxAgeS = MAX_AGE_S, scanDeadlineMs = SCAN_DEADLINE_MS }) {
  const file = path.join(runsDir, `${key}.residue.json`);
  let lastStartMs = null;
  let inflight = null; // Promise while a publish runs (cache read or scan)
  let lastMainWhy = null; // the last logged reason the main worktree could not be resolved: log again only when it changes

  let lastScanWhy = null; // same for a scan that ran and failed: a repeating failure is one line, a changed reason is a new line, a success resets
  function scanFailed(why) {
    if (why !== lastScanWhy) log(`${why}; keeping the previous file`);
    lastScanWhy = why;
    return false;
  }

  // Write the fact file for one report (scan output or shared-cache entry). False when the live dir vanished
  // (teardown: do not recreate it) or the write failed (one line, previous file kept).
  function publishReport(report, auto) {
    if (!fs.existsSync(runsDir)) return false; // the live dir vanished while the scan ran (teardown): do not recreate it
    try { writeAtomic(file, `${JSON.stringify(buildResidueFact({ key, report, atMs: now(), auto }), null, 2)}\n`); lastScanWhy = null; return true; } catch (e) { return scanFailed(`residue write failed: ${e.message}`); }
  }

  function finish(r, auto) {
    if (r.error || r.code !== 0) return scanFailed(`residue scan failed (${failureWhy(r)})`);
    let report;
    try { report = JSON.parse(r.out); } catch (e) { return scanFailed(`residue scan output unparseable (${e.message})`); }
    if (!report || !Array.isArray(report.worktrees)) return scanFailed('residue scan output has no worktrees[]');
    return publishReport(report, auto);
  }

  // A partial report (the sweep's soft deadline passed mid-scan: `partial: true`) is publishable — the
  // file it writes is better than the stale one — but it is NOT a complete scan: it must not be cached, or the
  // shared-cache gate would suppress the retry that is supposed to produce the full report for every seat.
  // Returns { published, partial }.
  function finishPartial(r, auto) {
    const ok = finish(r, auto);
    let partial = false;
    if (ok) { try { partial = JSON.parse(r.out).partial === true; } catch (_e) { partial = false; } }
    return { published: ok, partial };
  }

  // Returns the in-flight Promise when the publish did work (a cache read or a scan; tests await it), else null
  // (throttled or already inflight). Never throws, never blocks.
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
        const common = await commonDirOf(main);
        const print = common ? repoFingerprint(common) : null;
        // Cross-seat shared cache (cpu4 S1, Fleet-Task 01MA2NT7CXBBXXWECXJG2EMNA3): any seat's publisher with the
        // SAME fingerprint within maxAgeS publishes from <git-common-dir>/autopilot-residue-scan.json instead of
        // spawning. The fingerprint is the only freshness key now (the old in-memory lastMain/lastPrint gate is
        // gone): a change forces a scan, throttleS stays the minimum interval, and a fingerprint that cannot be
        // read (null) always scans.
        if (print !== null) {
          const cached = readScanCache(common, print, maxAgeS * 1000, nowMs);
          if (cached) return publishReport(cached.report, readAutoRecord(common));
        }
        // Two publishers (two seats) reaching the same fingerprint change together must not both spawn: under the
        // cache file's flock the child re-checks the cache (the other seat may have written it while we waited),
        // serves it when fresh, and otherwise runs the sweep INSIDE the lock and atomically rewrites the entry
        // before exiting (the lock dies with the process). The wait is bounded: a waiter that cannot get the lock
        // in SCAN_LOCK_WAIT_MS scans in-process anyway (worst case two scans — the CPU cost this cache exists to
        // avoid — never wrong numbers; every reader re-checks the entry before serving it).
        const lockPath = common ? path.join(common, `${SCAN_CACHE_FILE}.lock`) : null;
        const lockArgs = (mode) => [scanCachePath(common), mode, print, String(maxAgeS * 1000), String(nowMs), nodeBin, sweep, main, String(scanDeadlineMs), String(SCAN_TIMEOUT_MS)];
        if (print !== null && lockPath) {
          const r = await runUnderFlock(lockPath, SCAN_LOCK_PROGRAM, lockArgs('scan'), SCAN_LOCK_WAIT_MS);
          // code 0: the lock child either printed the report body (r.out) or found a fresh entry already cached
          // (a seat won the race while we waited; empty stdout) — the re-check below serves either case.
          // code null: flock could not run or the child died on its timeout — scan in-process.
          if (r && r.code === 0 && r.out) {
            try {
              const report = JSON.parse(r.out);
              if (report && Array.isArray(report.worktrees)) return publishReport(report, readAutoRecord(common));
            } catch (_e) { /* unreadable between lock and publish: fall through and scan in-process */ }
          }
          // The waiter's re-check (`cache` mode) also runs under the lock: the winner may have left a fresh entry
          // for this fingerprint the moment it released. A second waiter or a failed scan just finds nothing.
          const served = await runUnderFlock(lockPath, SCAN_LOCK_PROGRAM, lockArgs('cache'), SCAN_LOCK_WAIT_MS);
          if (served && served.code === 0 && served.out) {
            try {
              const report = JSON.parse(served.out);
              if (report && Array.isArray(report.worktrees)) return publishReport(report, readAutoRecord(common));
            } catch (_e) { /* nothing usable: fall through and scan in-process */ }
          }
        }
        const res = await scanAndPublish(main, common, print, nowMs);
        return res.published;
      } catch (e) { log(`residue publish failed: ${e.message}`); return false; } finally { inflight = null; }
    })();
    return inflight;
  }

  // Spawn the sweep in-process (no lock: the caller could not get one — flock missing, or the child died
  // unreadable), publish the fact, and cache a COMPLETE report with an atomic in-process write. A failed or
  // partial scan never touches the cache, so a bad spawn cannot poison what the other seats read.
  async function scanAndPublish(main, common, print, nowMs) {
    const scanned = await capture(nodeBin, [sweep, 'scan', '--repo', main, '--json', '--deadline-ms', String(scanDeadlineMs)], SCAN_TIMEOUT_MS);
    const res = finishPartial(scanned, readAutoRecord(common));
    // A cache entry is only worth writing when the report is complete AND within the in-process read cap: a
    // truncated (MAX_OUT_BYTES-capped) or partial report must never become what every seat reads for maxAgeS.
    if (res.published && !res.partial && print !== null && common && scanned.out.length < MAX_OUT_BYTES) {
      try { writeScanCache(common, print, nowMs, JSON.parse(scanned.out)); } catch (_e) { /* best-effort; the fact file is already published */ }
    }
    return res;
  }

  return { publish, file };
}

module.exports = { failureWhy, SCHEMA, AUTO_SCHEMA, AUTO_FILE, NEEDS_HUMAN_CAP, autoFields, THROTTLE_S, MAX_AGE_S, SCAN_CACHE_SCHEMA, SCAN_CACHE_FILE, REAPABLE_CLASSES, buildResidueFact, createResiduePublisher };
