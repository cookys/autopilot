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
// two at once. THROTTLE_S is residue.scan_interval_s (default 1800). A complete scan is shared across seats through
// <git-common-dir>/autopilot-residue-scan.json: the same fingerprint, younger than MAX_AGE_S, is published instead of
// spawning. A scan that stops early (`partial: true`) is written only to autopilot-residue-scan-partial.json, same
// schema, report kept as-is. It never replaces the complete file. After the fingerprint match misses, the newer of
// those two files is reused while its age is within the scan interval, fingerprint ignored, so every watcher on the
// repo shares one partial result. The re-check (both rules) and the scan run under the cache file's flock, so seats
// that arrive together serialise: one spawns, the waiter publishes the entry it left behind (cpu4 S1,
// Fleet-Task 01MA2NT7CXBBXXWECXJG2EMNA3). Every spawn also carries `--deadline-ms SCAN_DEADLINE_MS`: the sweep classifies rows under a soft deadline
// and prints a partial report (`partial: true`, one stderr line) when the repo's git blocks, so a wedged repo bounds the
// run instead of burning a core for ever (Fleet-Task 01M9SEWDGX2VX7PZHN0W8Q1HAW). A partial report is still published.
// Reusing either shared file sets the publisher's next start from that file's scanned_at (interval rule) or from the
// MAX_AGE_S horizon (fingerprint rule), so the panel does not keep a result past that bound. On any failure (spawn error, non-zero
// exit, unparseable output, timeout) the previous file is left in place
// and one line is logged; the next attempt is due after RETRY_S (300 s, or the throttle when that is shorter).
// A partial report is likewise shared and kept for RETRY_S only. The fact's `at` is when the published scan finished,
// not when it was written out: a reused result keeps its own time. If the main worktree cannot be resolved the publish is skipped the same way
// (scanning the supplied checkout instead would silently change what is counted). A fingerprint that cannot be read always scans.

const { cleanGitEnv } = require('./git-env');
const { DEFAULTS } = require('../../scripts/lib/residue-config.js');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// fs-only fingerprint of what decides the residue classes: branch refs, packed-refs, HEAD and each linked worktree's HEAD.
// Never throws: any read problem returns null (= unknown, scan).
// autopilot-residue-auto.json is deliberately NOT a key: that file is written by `repo-residue-sweep.js reap --auto`
// (the rail closeout), which only rewrites it on its own 24 h cadence. Its mtime has no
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
// The one copy of the default interval lives on residue-config DEFAULTS.scan_interval_s. Watchers pass the resolved
// config value; this constant is the fallback when a caller does not.
const THROTTLE_S = DEFAULTS.scan_interval_s;
// A scan costs 150-275 git execs. A fingerprint-identical complete result is reused for at most MAX_AGE_S (dirty/clean
// state of a worktree is not part of the fingerprint). 3600 s is that complete-cache TTL: an unchanged repo is scanned
// at most once per 60 minutes across ALL seats (Fleet-Task 01MA2NT7CXBBXXWECXJG2EMNA3, cpu4 §1.5 S1). A partial result,
// or a complete one whose fingerprint no longer matches, is reused only while it is younger than the scan interval,
// so a busy repo shares one truncated scan instead of repeating it on every watcher.
const MAX_AGE_S = 3600;
// A failed or partial scan does not wait the whole interval. A scan that TIMED OUT is the exception: it waits the
// full interval, because the box already spent a whole scan on it and retrying in RETRY_S only repeats that.
const RETRY_S = 300;
const SCAN_TIMEOUT_MS = 45000;
// The sweep's own soft deadline, passed as --deadline-ms on every spawn: it stops classifying further rows
// once spent and prints a partial report, so the child ends before SCAN_TIMEOUT_MS even on a repo whose git blocks.
const SCAN_DEADLINE_MS = 30000;
const MAX_OUT_BYTES = 8 * 1024 * 1024;
const AUTO_SCHEMA = 'autopilot.residue-auto/1';
const AUTO_FILE = 'autopilot-residue-auto.json';
// Cross-seat shared scan cache in the repo's git common dir (visible to every seat's watcher on this repo):
// { schema, fingerprint, scanned_at, report } where report is the `scan --json` body. The complete file holds only
// a finished report and is reused on fingerprint match within MAX_AGE_S. The partial file holds an unfinished
// report (`partial: true` kept) and is never copied over the complete file. The newer of the two is reused within
// the scan interval without comparing fingerprints. Both are written atomically (tmp + rename).
const SCAN_CACHE_SCHEMA = 'autopilot.residue-scan-cache/1';
const SCAN_CACHE_FILE = 'autopilot-residue-scan.json';
const SCAN_PARTIAL_FILE = 'autopilot-residue-scan-partial.json';
// How long a publisher that must scan waits for another seat's lock before degrading. The holder runs a sweep
// whose soft deadline is SCAN_DEADLINE_MS and whose hard bound is SCAN_TIMEOUT_MS; a waiter that cannot get in
// within this window does not queue behind a wedged seat, it scans itself (worst case: two scans, the CPU cost
// this cache exists to avoid — never wrong numbers, every reader re-checks the entry before serving it).
const SCAN_LOCK_WAIT_MS = 35000;
const NEEDS_HUMAN_CAP = 20;
const REAPABLE_CLASSES = ['clean-integrated', 'missing-dir'];
const SWEEP = path.join(__dirname, '..', '..', 'scripts', 'repo-residue-sweep.js');
const NATIVE_DEADLINE_MS = '120000';
const NATIVE_TIMEOUT_MS = 130000;

// Read-only residue scan. An absolute AUTOPILOT_AP_SCAN wins. Next, realpath of
// `fleet` on PATH and ap-scan in that same directory. Then the bundled binary.
// A relative env value is ignored. No hardcoded version path. Missing all three
// keeps the node sweep. Exit 3 or 4 keeps the previous fact and does not fall back.
function resolveApScan() {
  const envBin = process.env.AUTOPILOT_AP_SCAN;
  const usable = (p) => {
    try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
  };
  if (typeof envBin === 'string' && path.isAbsolute(envBin) && usable(envBin)) return envBin;
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    let realFleet;
    try { realFleet = fs.realpathSync(path.join(dir, 'fleet')); } catch { continue; }
    const sibling = path.join(path.dirname(realFleet), 'ap-scan');
    if (usable(sibling)) return sibling;
  }
  const bundled = path.join(__dirname, '..', '..', 'bin', 'native', 'ap-scan');
  if (usable(bundled)) return bundled;
  return null;
}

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
function capture(bin, args, timeoutMs, env) {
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
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(env) });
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
// Both files live in the git common dir so every seat's publisher on this repo sees them. Fail-closed: unreadable,
// foreign-schema, a negative age (clock went backwards), a missing worktrees array, or a stale entry reads as
// "no usable cache" and the caller scans. A failed scan never touches either file.

function scanCachePath(common) {
  return common ? path.join(common, SCAN_CACHE_FILE) : null;
}
function partialCachePath(common) {
  return common ? path.join(common, SCAN_PARTIAL_FILE) : null;
}

// A parsed cache doc with a usable age, or null. Negative age, bad schema, a missing worktrees array, and a
// fingerprint that is not a string are absent (bad file -> the caller scans). The interval rule skips comparing
// fingerprint values; it does not skip this type check.
function usableScanDoc(doc, nowMs) {
  if (!doc || typeof doc !== 'object' || doc.schema !== SCAN_CACHE_SCHEMA) return null;
  if (typeof doc.fingerprint !== 'string') return null;
  if (typeof doc.scanned_at !== 'number' || !Number.isFinite(doc.scanned_at)) return null;
  if (!doc.report || typeof doc.report !== 'object' || !Array.isArray(doc.report.worktrees)) return null;
  const age = nowMs - doc.scanned_at;
  if (!(age >= 0)) return null;
  return { doc, age };
}

function readScanDoc(p) {
  if (!p) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_e) { return null; }
}

// Fingerprint match on the complete file within maxAgeMs wins. Otherwise the newer of the two files within
// intervalMs is reused and the fingerprint is not compared. -> { doc, rule: 'fingerprint'|'interval' } | null.
function readReusableScan(common, fingerprint, maxAgeMs, intervalMs, nowMs) {
  if (!common || fingerprint == null) return null;
  const complete = usableScanDoc(readScanDoc(scanCachePath(common)), nowMs);
  if (complete && complete.doc.fingerprint === fingerprint && complete.doc.report.partial !== true && complete.age < maxAgeMs) {
    return { doc: complete.doc, rule: 'fingerprint' };
  }
  const partial = usableScanDoc(readScanDoc(partialCachePath(common)), nowMs);
  const ranked = [complete, partial].filter(Boolean).sort((a, b) => b.doc.scanned_at - a.doc.scanned_at);
  if (ranked.length && ranked[0].age < (ranked[0].doc.report.partial === true ? Math.min(intervalMs, RETRY_S * 1000) : intervalMs)) return { doc: ranked[0].doc, rule: 'interval' };
  return null;
}

// Atomic write: tmp file in the same dir, then rename. Best-effort: a failure here must not fail the publish
// (the fact file was already written); the next publisher simply scans again. `filePath` selects complete vs partial.
function writeScanCacheFile(filePath, fingerprint, scannedAtMs, report, measuredAtMs) {
  if (!filePath) return false;
  const tmp = `${filePath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ schema: SCAN_CACHE_SCHEMA, fingerprint, scanned_at: scannedAtMs, measured_at: measuredAtMs, report })}\n`);
    fs.renameSync(tmp, filePath);
    return true;
  } catch (_e) {
    try { fs.unlinkSync(tmp); } catch (_cleanup) { /* best effort */ }
    return false;
  }
}

function writeScanCache(common, fingerprint, scannedAtMs, report, measuredAtMs) {
  return writeScanCacheFile(scanCachePath(common), fingerprint, scannedAtMs, report, measuredAtMs);
}
function writePartialScanCache(common, fingerprint, scannedAtMs, report, measuredAtMs) {
  return writeScanCacheFile(partialCachePath(common), fingerprint, scannedAtMs, report, measuredAtMs);
}

// Run `flock -w <s> <lockfile> node -e <program> <args...>` and await its exit. -> Promise<{ code, out } | null>
// (null = flock could not run: unavailable binary or spawn error; the caller then works without the lock.
// `{ code: 4, out: '' }` = the wait ran past `timeoutMs + holdMs` and the child was killed — the scan TIMED OUT,
// which is not a plain failure: the caller waits the whole scan interval instead of retrying after RETRY_S.
// `holdMs` is how much longer than the lock wait the child is allowed to live, because the child may run a whole
// scan with its own (longer) bound.) Async on purpose: the lock child may run a whole scan, and publish() must
// never block the watcher's loop — the same "never on the tick's critical path" rule the scan itself follows.
function runUnderFlock(lockPath, program, args, timeoutMs, holdMs = 10000) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    let child;
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_e) { /* gone */ } done({ code: 4, out: '' }); }, timeoutMs + holdMs);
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
//   1. re-check both files — another seat may have finished or stored a partial while we waited for the lock.
//      The same two rules as the parent: fingerprint match on a complete entry within maxAgeMs, else the newer
//      file whose age is within the scan interval (fingerprint not compared);
//   2. print the cached report body when either rule hits ("cache" mode, the waiter then publishes it, no spawn);
//   3. otherwise run the sweep ourselves. A complete report is written atomically to the complete file and printed.
//      A partial report (`partial: true`) is written atomically to the partial file only — the report body is kept
//      as-is — and printed. It must not replace the complete file.
// The lock is released by process exit, so a killed sweep cannot wedge the other seats. The program runs via
// `node -e` as its own process: it must require fs and child_process itself (no path assumption).
const SCAN_LOCK_PROGRAM = `
const fs = require('fs');
const { spawn } = require('child_process');
function done(r) { process.exitCode = r.code === null ? 1 : r.code; }
try {
  const [file, mode, fingerprint, maxAgeMs, nowMs, nodeBin, sweep, repo, deadlineMs, timeoutMs, partialFile, intervalMs, retryMs] = process.argv.slice(1);
  const loadUsable = (p) => {
    try {
      const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!doc || doc.schema !== 'autopilot.residue-scan-cache/1') return null;
      if (typeof doc.fingerprint !== 'string') return null;
      if (typeof doc.scanned_at !== 'number' || !Number.isFinite(doc.scanned_at)) return null;
      if (!doc.report || !Array.isArray(doc.report.worktrees)) return null;
      const age = Number(nowMs) - doc.scanned_at;
      if (!(age >= 0)) return null;
      return { doc, age };
    } catch (_e) { return null; }
  };
  // Exit only from the write callback. process.exit right after write drops whatever is still
  // sitting in the pipe when the report is larger than one pipe buffer (Fleet-Task hp2c).
  const writeOut = (body, code) => {
    process.stdout.write(body, () => { process.exit(code); });
  };
  const emit = (hit) => {
    writeOut(JSON.stringify({ report: hit.doc.report, scanned_at: hit.doc.scanned_at, measured_at: hit.doc.measured_at, rule: hit.rule }), 0);
  };
  const readFresh = () => {
    const complete = loadUsable(file);
    if (complete && complete.doc.fingerprint === fingerprint && complete.doc.report.partial !== true && complete.age < Number(maxAgeMs)) return { doc: complete.doc, rule: 'fingerprint' };
    const ranked = [complete, loadUsable(partialFile)].filter(Boolean).sort((a, b) => b.doc.scanned_at - a.doc.scanned_at);
    if (ranked.length && ranked[0].age < (ranked[0].doc.report.partial === true ? Math.min(Number(intervalMs), Number(retryMs)) : Number(intervalMs))) return { doc: ranked[0].doc, rule: 'interval' };
    return null;
  };
  const fresh = readFresh();
  if (mode === 'cache') {
    if (fresh) emit(fresh);
    else process.exit(0);
  } else if (fresh) {
    emit(fresh);
  } else {
  let out = '';
  let settled = false;
  const started = Date.now();
  const apScan = process.argv[14] || '';
  const nativeTimeout = process.argv[15] || '';
  const child = apScan
    ? spawn(apScan, ['residue', '--repo', repo, '--json', '--deadline-ms', '${NATIVE_DEADLINE_MS}'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, AUTOPILOT_RESIDUE_SWEEP: sweep } })
    : spawn(nodeBin, [sweep, 'scan', '--repo', repo, '--json', '--deadline-ms', deadlineMs], { stdio: ['ignore', 'pipe', 'pipe'] });
  const fail = (r) => { if (!settled) { settled = true; clearTimeout(timer); try { child.kill('SIGKILL'); } catch (_e) { /* gone */ } done(r); } };
  const timer = setTimeout(() => fail({ code: 4 }), Number(apScan ? (nativeTimeout || ${NATIVE_TIMEOUT_MS}) : timeoutMs));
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
    // A replayed old report must not be stored again under a new scanned_at.
    if (report.stale === true) { done({ code: 3, err: 'sweep replayed an old report' }); return; }
    const dest = report.partial === true ? partialFile : file;
    const measuredAt = Number(nowMs) + (Date.now() - started);
    if (dest) {
      try {
        const tmp = dest + '.tmp-' + process.pid;
        fs.writeFileSync(tmp, JSON.stringify({ schema: 'autopilot.residue-scan-cache/1', fingerprint, scanned_at: Number(nowMs), measured_at: measuredAt, report }) + '\\n');
        fs.renameSync(tmp, dest);
      } catch (_e) { /* the cache is best-effort; the report is on stdout and gets published */ }
    }
    writeOut(JSON.stringify({ report: report, scanned_at: Number(nowMs), measured_at: measuredAt, rule: report.partial === true ? 'interval' : 'fingerprint' }), 0);
  });
  }
} catch (e) { try { process.stderr.write(String((e && e.message) || e)); } catch (_e2) { /* gone */ } process.exit(1); }
`;

// `repo` is a directory or a function returning one (the watcher passes a function: its repository root can change).
function createResiduePublisher({ runsDir, key, repo, writeAtomic, log = () => {}, now = Date.now, sweep = SWEEP, nodeBin = process.execPath, throttleS = THROTTLE_S, maxAgeS = MAX_AGE_S, scanDeadlineMs = SCAN_DEADLINE_MS, lockWaitMs = SCAN_LOCK_WAIT_MS }) {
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
  // When the scan behind a shared entry finished; an entry written before that field has its start time.
  const measuredOf = (doc) => (Number.isFinite(doc.measured_at) ? doc.measured_at : doc.scanned_at);

  function publishReport(report, auto, measuredMs) {
    if (!fs.existsSync(runsDir)) return false; // the live dir vanished while the scan ran (teardown): do not recreate it
    try { writeAtomic(file, `${JSON.stringify(buildResidueFact({ key, report, atMs: measuredMs, auto }), null, 2)}\n`); lastScanWhy = null; return true; } catch (e) { return scanFailed(`residue write failed: ${e.message}`); }
  }

  function finish(r, auto, measuredMs) {
    if (r.error || r.code !== 0) return scanFailed(`residue scan failed (${failureWhy(r)})`);
    let report;
    try { report = JSON.parse(r.out); } catch (e) { return scanFailed(`residue scan output unparseable (${e.message})`); }
    if (!report || !Array.isArray(report.worktrees)) return scanFailed('residue scan output has no worktrees[]');
    // ap-scan replays an old report when another scan holds its lock. It is not this scan's answer.
    if (report.stale === true) return scanFailed('residue scan replayed an old report');
    return publishReport(report, auto, measuredMs);
  }

  // A partial report (the sweep's soft deadline passed mid-scan: `partial: true`) is publishable. It is stored
  // in the partial shared file, not the complete one, so a later fingerprint match still serves a finished report.
  // Returns { published, partial }.
  function finishPartial(r, auto, measuredMs) {
    const ok = finish(r, auto, measuredMs);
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
    // Counting from `fromMs`, make the next start due after RETRY_S instead of the whole interval.
    const retrySoon = (fromMs) => { lastStartMs = fromMs - Math.max(0, throttleS - RETRY_S) * 1000; };
    // This publish's scan ran out of time. A timeout is the one failure that does NOT get the short retry: the
    // machine was already busy for a whole scan, so `lastStartMs` stays at `nowMs` and the next attempt waits the
    // full interval. One flag per publish (this closure), never shared between publishes.
    let timedOut = false;
    const run = async () => {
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
        // Shared cache (cpu4 S1, Fleet-Task 01MA2NT7CXBBXXWECXJG2EMNA3). First a complete entry with this fingerprint
        // within maxAgeS. If that misses, the newer of the complete file and the partial file within throttleS,
        // fingerprint not compared. A fingerprint that cannot be read (null) always scans. Reuse pins lastStartMs so
        // the next scan is due at the end of the interval (partial / changed fingerprint) or by MAX_AGE_S (same fingerprint).
        const adopt = (hit) => {
          if (hit.doc.report.partial === true) retrySoon(hit.doc.scanned_at);
          else if (hit.rule === 'interval') lastStartMs = hit.doc.scanned_at;
          else lastStartMs = Math.min(nowMs, hit.doc.scanned_at + (maxAgeS - throttleS) * 1000);
        };
        // The lock child returns { report, scanned_at, rule } for the entry it actually served or wrote.
        // Scheduling uses that payload, not a cache read after the lock is gone.
        const adoptLocked = (raw) => {
          let payload;
          try { payload = JSON.parse(raw); } catch (_e) { return null; }
          const report = payload && payload.report;
          if (!report || !Array.isArray(report.worktrees)) return null;
          if (typeof payload.scanned_at !== 'number' || !Number.isFinite(payload.scanned_at)) return null;
          if (payload.rule !== 'interval' && payload.rule !== 'fingerprint') return null;
          adopt({ rule: payload.rule, doc: { scanned_at: payload.scanned_at, report } });
          return publishReport(report, readAutoRecord(common), measuredOf(payload));
        };
        if (print !== null) {
          const cached = readReusableScan(common, print, maxAgeS * 1000, throttleS * 1000, nowMs);
          if (cached) { adopt(cached); return publishReport(cached.doc.report, readAutoRecord(common), measuredOf(cached.doc)); }
        }
        // Two publishers reaching a scan together must not both spawn: under the cache file's flock the child
        // re-checks both files (the other seat may have written one while we waited), serves a hit, and otherwise
        // runs the sweep INSIDE the lock and atomically writes the complete or partial file before exiting (the
        // lock dies with the process). The wait is bounded: a waiter that cannot get the lock in SCAN_LOCK_WAIT_MS
        // scans in-process anyway (worst case two scans — never wrong numbers; every reader re-checks before serving).
        const lockPath = common ? path.join(common, `${SCAN_CACHE_FILE}.lock`) : null;
        const apScan = sweep === SWEEP ? resolveApScan() : null;
        const lockArgs = (mode) => [scanCachePath(common), mode, print, String(maxAgeS * 1000), String(nowMs), nodeBin, sweep, main, String(scanDeadlineMs), String(SCAN_TIMEOUT_MS), partialCachePath(common), String(throttleS * 1000), String(RETRY_S * 1000), apScan || '', String(NATIVE_TIMEOUT_MS)];
        if (print !== null && lockPath) {
          const r = await runUnderFlock(lockPath, SCAN_LOCK_PROGRAM, lockArgs('scan'), lockWaitMs, (apScan ? NATIVE_TIMEOUT_MS : SCAN_TIMEOUT_MS) + 5000);
          // code 0 with stdout: the lock child printed the report it decided on, plus that report's own
          // scanned_at and rule. Adopt those. Do not re-read the cache after the lock drops — another seat
          // may have replaced the file with a newer entry, and the next scan time follows the report we got.
          // code 4: the scan TIMED OUT (the child's own bound, or the parent's hold on it). Do not scan again
          // here and do not take the short retry — wait the whole interval.
          // code null: flock could not run — scan in-process.
          if (r && (r.code === 4 || (apScan && r.code === 3))) {
            if (r.code === 4) timedOut = true;
            if (apScan) {
              try { process.stderr.write(`residue: ap-scan exit ${r.code}; keeping the previous file\n`); } catch (_e) { /* gone */ }
              return scanFailed(`residue: ap-scan exit ${r.code}`);
            }
            return scanFailed('residue: scan timed out');
          }
          if (r && r.code === 0 && r.out) {
            const published = adoptLocked(r.out);
            if (published !== null) return published;
          }
          // The waiter's re-check (`cache` mode) also runs under the lock: the winner may have left a fresh entry
          // for this fingerprint the moment it released. A second waiter or a failed scan just finds nothing.
          const served = await runUnderFlock(lockPath, SCAN_LOCK_PROGRAM, lockArgs('cache'), lockWaitMs);
          if (served && served.code === 0 && served.out) {
            const published = adoptLocked(served.out);
            if (published !== null) return published;
          }
        }
        const res = await scanAndPublish(main, common, print, nowMs);
        if (res.partial) retrySoon(nowMs);
        if (res.timedOut) timedOut = true;
        return res.published;
      } catch (e) { log(`residue publish failed: ${e.message}`); return false; }
    };
    inflight = run().then((ok) => { if (!ok && !timedOut) retrySoon(nowMs); return ok; }).finally(() => { inflight = null; });
    return inflight;
  }

  // Spawn the sweep in-process (no lock: the caller could not get one — flock missing, or the child died
  // unreadable) and publish the fact. A complete report is written to the complete shared file; a partial report
  // is written to the partial file only, report body unchanged. A failed scan touches neither file. A truncated
  // (MAX_OUT_BYTES-capped) stdout is not written, so a cut-off body cannot become what other seats read.
  async function scanAndPublish(main, common, print, nowMs) {
    const apScan = sweep === SWEEP ? resolveApScan() : null;
    const started = Date.now();
    const scanned = apScan
      ? await capture(apScan, ['residue', '--repo', main, '--json', '--deadline-ms', NATIVE_DEADLINE_MS], NATIVE_TIMEOUT_MS, { ...process.env, AUTOPILOT_RESIDUE_SWEEP: sweep })
      : await capture(nodeBin, [sweep, 'scan', '--repo', main, '--json', '--deadline-ms', String(scanDeadlineMs)], SCAN_TIMEOUT_MS);
    const measuredMs = nowMs + (Date.now() - started);
    if (apScan && (scanned.code === 3 || scanned.code === 4)) {
      try { process.stderr.write(`residue: ap-scan exit ${scanned.code}; keeping the previous file\n`); } catch (_e) { /* gone */ }
    }
    // A capture that hit its own bound, or ap-scan reporting its deadline (exit 4), is a timeout: the caller waits
    // the whole interval instead of the short retry.
    const timedOut = (scanned.error && scanned.error.message === 'timeout') || Boolean(apScan && scanned.code === 4);
    const res = finishPartial(scanned, readAutoRecord(common), measuredMs);
    if (res.published && print !== null && common && scanned.out.length < MAX_OUT_BYTES) {
      try {
        const report = JSON.parse(scanned.out);
        if (res.partial) writePartialScanCache(common, print, nowMs, report, measuredMs);
        else writeScanCache(common, print, nowMs, report, measuredMs);
      } catch (_e) { /* best-effort; the fact file is already published */ }
    }
    return { ...res, timedOut };
  }

  return { publish, file };
}

module.exports = { failureWhy, SCHEMA, AUTO_SCHEMA, AUTO_FILE, NEEDS_HUMAN_CAP, autoFields, THROTTLE_S, MAX_AGE_S, RETRY_S, SCAN_CACHE_SCHEMA, SCAN_CACHE_FILE, REAPABLE_CLASSES, buildResidueFact, createResiduePublisher };
