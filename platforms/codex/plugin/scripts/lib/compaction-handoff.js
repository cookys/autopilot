'use strict';

/**
 * compaction-handoff.js — the deterministic handoff a session needs across an auto-compaction.
 * Mechanism only: it reads state that is already on disk and records numbers; it never tells the
 * model what to do (the T1/T2 wording and skill text are guidance and live elsewhere).
 *
 * Three jobs, one module (all fail-open, Node >= 20.10, built-ins only):
 *   1. buildHandoff()  — PreCompact (hooks/state-checkpoint.js): the sections written into the
 *      compaction-state file, in injection order: project/git -> dispatches -> marker and decision
 *      ledger -> model handoff note -> (caller's machine state) -> transcript tail. Every section
 *      that cannot be read says "unavailable: <reason>" instead of failing the hook. The size is
 *      bounded: each section has its own cap and the tail gets what is left.
 *   2. budgetWarning() — SessionStart (any source): the EFFECTIVE T2 (the same context-budget-lib.js
 *      tier the context-budget judgment fires at: tiersForKnownWindow with the model window and the seat's
 *      autoCompactWindow, or the configured t2 when the window is unknown) plus the gap must fit under the
 *      compaction point (point - AUTOCOMPACT_BUFFER, scripts/lib/autocompact-window.js), else Claude Code
 *      compacts before T2 can remind (with auto-compact set, T2 is only a handoff reminder). One line,
 *      nothing is changed; a value that cannot be read is stated as 讀不到, never a guessed number.
 *   3. recordCompactionPoint() — SessionStart(compact): append the last compact_boundary's
 *      preTokens plus the resolved window and CC version to a calibration jsonl, so the real
 *      compaction point can be compared with the buffer constant below.
 *
 * The workflow-snapshot collector (scripts/lib/workflow-snapshot.js) is reused for the session
 * marker, stage, task card and decision ledger lines; this module does not re-read them.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const runtimePaths = require('./runtime-paths');
const { capHandoffBytes } = require('./handoff-cap.js');
const hubIds = require('./handoff-hub-ids.js');

// Claude Code reserves a fixed buffer under the auto-compact window: /context prints
// "Autocompact buffer: 33k" (measured on CC 2.1.30x). Compaction fires at window - this.
// The value is AUTOCOMPACT_BUFFER from scripts/lib/autocompact-window.js (no second copy).
const { AUTOCOMPACT_BUFFER: AUTOCOMPACT_BUFFER_TOKENS } = require('./autocompact-window.js');
// Defaults live in config-path.js readContextBudget (t2 150k absolute, gap 17k between T2 - the "prepare, write the
// handoff, keep working" point - and the compaction point); these mirror them for callers that import the numbers.
const DEFAULT_GAP_TOKENS = 17_000;
const DEFAULT_T2_TOKENS = 150_000;

// Body budget (bytes) for the sections below plus the tail. SessionStart injects at most 10000
// characters in total (base context + wrapper ~1.9k), so this stays well inside it.
// At most 40% of BODY_CAP (2760 B) is reserved for inbound + Fleet State, leaving about 4.1 KB for git, dispatch, marker,
// the model note and transcript tail. The model's own handoff note is the most valuable part after a compaction, the transcript tail is auxiliary: the model
// section gets at least MODEL_MIN bytes (SECTION_CAPS.model) and takes whatever git / dispatch / marker leave unused;
// when it needs more than is left, those three shrink (never below SECTION_FLOOR) instead. The tail gets the remainder.
// 6900 + the checkpoint wrapper (~2.9k) stays under SessionStart's 10000-character injection limit.
const BODY_CAP = 6900;
const SECTION_CAPS = { git: 1700, dispatch: 1100, marker: 1500, model: 4000 };
const SECTION_FLOOR = 300;
const MODEL_ROOM_MIN = 1800; // below this much room for the model note the fleet block shrinks (buildHandoff)
// Unanswered fleet messages (opts.inbound): a reserved section the size cap never cuts. Its bytes come off the top of
// BODY_CAP before any other section is sized. When more are unanswered than fit, the newest are kept and the count of
// older ones is written. Bodies are data: every field is escaped (the restore block is wrapped in a tag).
const RESERVED_CAP = Math.floor(BODY_CAP * 0.4);
// The inbound section is bounded by RESERVED_CAP (the combined inbound + Fleet State allocation); FLEET_FLOOR of it stays for Fleet State.
const FLEET_FLOOR = 1500;
const INBOUND_BUDGET = RESERVED_CAP - FLEET_FLOOR;
const INBOUND_REREAD_PLACEHOLDER = 'compaction 前可能有 fleet 訊息沒讀到：呼叫 `recent` 並設 `unseen_only=true`，或執行 `fleet recent --unseen`（待上線）';
// A note written within this long ago, or whose size/mtime moves while it is read, may be mid-write (the model writes
// it with the Write tool; atomicity is not under our control, so the reader guards).
const STABLE_AGE_MS = 2000;
const STABLE_WAIT_MS = 300;
const STABLE_TRIES = 3;
const UNSTABLE_MARK = '\n[possibly incomplete: the handoff file was still being written when read]';
const TAIL_MIN_BYTES = 400;
const GIT_TIMEOUT_MS = 3000;
const DISPATCH_TIMEOUT_MS = 4000;
const PROBE_TIMEOUT_MS = 2000;
// One wall-clock bound for the whole handoff. Every spawn below also has its own timeout, but they add up (6 git
// calls + the dispatch list + a liveness probe per running row); each one is cut to what is left of this, and a
// section that finds nothing left says "unavailable: handoff deadline reached".
const HANDOFF_DEADLINE_MS = 8000;
const DEADLINE_REASON = 'handoff deadline reached';
const DIRTY_FILE_CAP = 15;
const WORKTREE_CAP = 6;
const RUNNING_CAP = 5;
const RECENT_ENDED_CAP = 3;
const TRANSCRIPT_SCAN_BYTES = 8 * 1024 * 1024;

function norm(raw) { return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64); }

function clip(v, n) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function unavailable(reason) { return `unavailable: ${clip(reason, 160)}`; }

// ms left before the absolute deadline (Infinity when there is none); a spawn timeout is the smaller of its own
// limit and this.
function msLeft(deadlineAt) { return Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : Infinity; }
function boundedTimeout(own, deadlineAt) { return Math.max(1, Math.min(own, Math.floor(msLeft(deadlineAt)))); }

// Open-task rows that fit a byte budget. The counter goes down (a counter that adds keeps every
// row that fits the original allowance). A previous "... N more" trailer is not a row.
function selectOpenTaskLines(lines, byteBudget) {
  const rows = (lines || []).filter((line) => /^\S+ \S+ /.test(line) && !/^\.\.\. \d+ more$/.test(line));
  let remaining = Math.max(0, byteBudget);
  const keep = [];
  for (const line of rows) {
    const need = Buffer.byteLength(line) + (keep.length ? 1 : 0);
    if (need > remaining) break;
    keep.push(line);
    remaining -= need;
  }
  return { keep, omitted: rows.length - keep.length };
}

// First fit uses the reserved cap. After the fleet block is scaled to leave the model note
// MODEL_ROOM_MIN, the list must use that tighter cap or it grows back into the note.
function followupReservedCap(spec) {
  if (!spec || !spec.scaled) return spec.reservedCap;
  return Math.min(spec.reservedCap, spec.bodyCap - spec.tableReserve - spec.modelRoomMin - spec.fixed - spec.floorReserve);
}

// Remaining time of the handoff deadline. Never a fixed 10s. Zero or less means do not spawn.
function followupTimeoutMs(deadlineAt) {
  const left = msLeft(deadlineAt);
  if (!Number.isFinite(left)) return HANDOFF_DEADLINE_MS;
  return Math.floor(left);
}

function followupListAddon(deadlineAt, opts = {}) {
  const timeoutMs = followupTimeoutMs(deadlineAt);
  if (!(timeoutMs > 0)) return '### 未結清單\n讀取失敗：handoff deadline reached\n';
  try {
    const env = { ...(opts.env || process.env) };
    if (!env.FLEET_BIN && env.AUTOPILOT_FLEET_BIN) env.FLEET_BIN = env.AUTOPILOT_FLEET_BIN;
    const text = require('../followup-list.js').hookText({ env, timeoutMs });
    const trimmed = String(text || '').replace(/\s*$/, '');
    if (!trimmed) return '### 未結清單\n讀取失敗：empty\n';
    return `### 未結清單\n${trimmed}\n`;
  } catch (e) {
    const reason = String(e && e.message || e).split('\n')[0].slice(0, 180);
    return `### 未結清單\n讀取失敗：${reason}\n`;
  }
}

function clipFollowup(addon, budget) {
  if (!addon || budget <= 0) return '';
  if (Buffer.byteLength(addon) <= budget) return addon;
  const body = addon.replace(/\n$/, '').split('\n').slice(1);
  const pack = (kept) => {
    const omitted = body.length - kept.length;
    const lines = ['### 未結清單', ...kept];
    if (omitted > 0) lines.push(`其餘 ${omitted} 列：node scripts/followup-list.js`);
    return `${lines.join('\n')}\n`;
  };
  let best = '';
  let lo = 0;
  let hi = body.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = pack(body.slice(0, mid));
    if (Buffer.byteLength(t) <= budget) { best = t; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best;
}

// Cut whole lines to a byte cap; says how many lines went. Never splits a multi-byte character.
function capLines(text, maxBytes) {
  const lines = String(text).split('\n');
  const out = [];
  let used = 0;
  let i = 0;
  const reserve = 36;
  for (; i < lines.length; i++) {
    const b = Buffer.byteLength(lines[i]) + 1;
    if (used + b + reserve > maxBytes && i > 0) break;
    out.push(lines[i]);
    used += b;
  }
  if (i < lines.length) out.push(`... ${lines.length - i} more lines cut`);
  return out.join('\n');
}

// --- git ------------------------------------------------------------------------------------

function defaultGit(cwd, args, deadlineAt) {
  const r = spawnSync('git', ['-C', cwd, ...args], { timeout: boundedTimeout(GIT_TIMEOUT_MS, deadlineAt), encoding: 'utf8' });
  if (r.error) return { ok: false, reason: r.error.code === 'ETIMEDOUT' ? 'git timed out' : r.error.message };
  if (r.status !== 0) return { ok: false, reason: clip((r.stderr || '').split('\n')[0] || `git exit ${r.status}`, 100) };
  return { ok: true, out: r.stdout.replace(/\s+$/, '') };
}

function gitSection(cwd, runner, deadlineAt) {
  const run = runner || ((c, a) => defaultGit(c, a, deadlineAt));
  if (!cwd) return unavailable('no cwd');
  const lines = [];
  const piece = (label, args, fmt) => {
    let r;
    if (msLeft(deadlineAt) <= 0) { lines.push(`${label}: ${unavailable(DEADLINE_REASON)}`); return; }
    try { r = run(cwd, args); } catch (e) { r = { ok: false, reason: e && e.message }; }
    if (!r || !r.ok) { lines.push(`${label}: ${unavailable(r && r.reason)}`); return; }
    try { lines.push(...fmt(r.out)); } catch (e) { lines.push(`${label}: ${unavailable(e && e.message)}`); }
  };
  // --show-current works on an unborn branch (rev-parse HEAD does not) and prints nothing when detached.
  piece('branch', ['branch', '--show-current'], (o) => [`branch: ${o || '(detached HEAD)'}`]);
  piece('head', ['log', '-1', '--format=%h %s'], (o) => [`HEAD: ${clip(o, 140)}`]);
  piece('uncommitted', ['status', '--porcelain'], (o) => {
    const n = o ? o.split('\n').filter(Boolean).length : 0;
    return [`uncommitted: ${n}`];
  });
  piece('worktrees', ['worktree', 'list'], (o) => {
    const n = o ? o.split('\n').filter(Boolean).length : 0;
    return [`worktrees: ${n}`];
  });
  return lines.join('\n');
}

// --- dispatches -----------------------------------------------------------------------------

function ageText(iso, now) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '?';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

function dispatchRunsDir(dirs) {
  return dirs.dispatchRuns || runtimePaths.runsDir(process.env);
}

// Reuses `dispatch-status.js --list` (the manifest reader) rather than parsing manifests again.
function dispatchSection({ sessionId, roots, now, dirs, statusScript, deadlineAt }) {
  const script = statusScript || path.join(__dirname, '..', 'dispatch-status.js');
  const dir = dispatchRunsDir(dirs);
  if (!dirs.dispatchRuns) {
    const ens = runtimePaths.ensureRunsDir(process.env);
    if (!ens.ok) return unavailable(`runs directory unusable: ${ens.reason}`);
  }
  if (msLeft(deadlineAt) <= 0) return unavailable(DEADLINE_REASON);
  const r = spawnSync(process.execPath, [script, '--list', '--dir', dir], { timeout: boundedTimeout(DISPATCH_TIMEOUT_MS, deadlineAt), encoding: 'utf8' });
  if (r.error) return unavailable(`dispatch-status failed: ${r.error.code || r.error.message}`);
  if (r.status !== 0) return unavailable(`dispatch-status exit ${r.status}${r.stderr ? `: ${String(r.stderr).trim().split('\n').pop().slice(0, 200)}` : ''}`);
  let rows;
  try { rows = JSON.parse(r.stdout); } catch { return unavailable('dispatch-status output is not JSON'); }
  if (!Array.isArray(rows)) return unavailable('dispatch-status output is not a list');
  // Ownership: this session's own runs, plus every run under them. The roots start as the marker's roots and
  // the run ids of rows whose session_id is this session; a row belongs when it names one of the roots as its
  // root_run_id or parent_run_id. A child's own session_id differs, so a session with no marker would otherwise
  // lose the hands its foreman launched. Descendants join the roots until nothing new matches (multi-level).
  const all = rows.filter(Boolean);
  const owned = new Set(roots);
  for (const m of all) if (sessionId && m.session_id === sessionId && m.run_id) owned.add(m.run_id);
  const mineSet = new Set();
  for (let grew = true; grew;) {
    grew = false;
    for (const m of all) {
      if (mineSet.has(m)) continue;
      const own = sessionId && m.session_id === sessionId;
      const byRoot = m.root_run_id && owned.has(m.root_run_id);
      const byParent = m.parent_run_id && owned.has(m.parent_run_id);
      if (own || byRoot || byParent) {
        mineSet.add(m); grew = true;
        if (m.run_id) owned.add(m.run_id);
      }
    }
  }
  const mine = all.filter((m) => mineSet.has(m));
  if (!mine.length) return `no dispatch manifest belongs to this session (${rows.length} in the runs directory)`;
  // "No ended_at" is not "running": a crashed run never writes it. The shown rows are asked to dispatch-status in one
  // call (`--alive`: lock, manifest pid, scope unit; no log read) and each answer is true / false / null. null (no lock,
  // no pid) and a probe that cannot finish in time stay UNKNOWN, never RUNNING. A call cut or failed part-way keeps the
  // answers already written; the first run without one is null and never retried (it may be the one that hangs and would
  // eat the time of the runs after it), and the next call starts behind it.
  const probeAll = (ids) => {
    const answers = [];
    while (answers.length < ids.length && msLeft(deadlineAt) > 0) {
      const rest = ids.slice(answers.length);
      const pr = spawnSync(process.execPath, [script, ...rest.flatMap((id) => ['--alive', id]), '--dir', dir], { timeout: boundedTimeout(PROBE_TIMEOUT_MS, deadlineAt), encoding: 'utf8' });
      const lines = String(pr.stdout || '').split('\n');
      const cut = Boolean(pr.error) || pr.status !== 0;
      if (cut) lines.pop(); // the last line may be half written
      const got = lines.filter(Boolean).slice(0, rest.length);
      for (const line of got) {
        try { const o = JSON.parse(line); answers.push(o && typeof o.alive === 'boolean' ? o.alive : null); } catch { answers.push(null); }
      }
      if ((cut || !got.length) && answers.length < ids.length) answers.push(null);
    }
    return answers;
  };
  const openRows = mine.filter((m) => !m.ended_at).reverse();
  const stateOf = new Map();
  const asked = openRows.slice(0, RUNNING_CAP);
  const answers = probeAll(asked.map((m) => String(m.run_id)));
  asked.forEach((m, i) => stateOf.set(m, answers[i] === true ? 'RUNNING' : (answers[i] === false ? 'GONE' : 'UNKNOWN')));
  const rank = { RUNNING: 0, UNKNOWN: 1, GONE: 2 };
  const running = openRows.slice(0, RUNNING_CAP).sort((a, b) => rank[stateOf.get(a)] - rank[stateOf.get(b)]);
  const ended = mine.filter((m) => m.ended_at).reverse().slice(0, RECENT_ENDED_CAP);
  const fmt = (m) => `  - ${clip(m.run_id, 40)} RUNNING ${clip(m.role, 14)} ${clip(m.runner, 12)}/${clip(m.model, 22)} started ${ageText(m.started_at, now)}`;
  const count = (s) => running.filter((m) => stateOf.get(m) === s).length;
  const lines = [`dispatches: ${openRows.length} without ended_at (${count('RUNNING')} running, ${count('UNKNOWN')} state unknown, ${count('GONE')} process gone), ${ended.length} most recent ended`];
  for (const m of running) if (stateOf.get(m) === 'RUNNING') lines.push(fmt(m));
  return lines.join('\n');
}

// --- marker / ledger ------------------------------------------------------------------------

function markerLedgerSection(snapshotResult) {
  if (!snapshotResult || snapshotResult.error !== undefined) {
    return unavailable(`workflow collector failed: ${clip(snapshotResult && snapshotResult.error, 100)}`);
  }
  const by = snapshotResult.snapshot && snapshotResult.snapshot.bySource;
  if (!by) return unavailable('collector returned no per-source lines');
  const lines = [];
  for (const [name, ls] of Object.entries(by)) {
    if (name === 'git' || name === 'dispatches') continue; // own sections above
    for (const line of ls) {
      if (/absent \(/.test(line)) continue;
      lines.push(line);
      if (lines.length === 4) return lines.join('\n');
    }
  }
  return lines.length ? lines.join('\n') : unavailable('no marker or ledger source produced a line');
}

// --- model handoff note ---------------------------------------------------------------------

function modelNotePath(sessionId, dirs) {
  let base = dirs.handoff || process.env.AUTOPILOT_MODEL_HANDOFF_DIR;
  if (!base) {
    const { resolveLiveDir } = require('./live-state-dir.js');
    base = path.join(resolveLiveDir({ warn: () => {} }).base, 'handoff');
  }
  return path.join(base, `${norm(sessionId)}.md`);
}

// The whole section, header and cut marker included, stays within SECTION_CAPS.model bytes whatever the path
// length: a long path is shown by its tail only.
function modelNoteSeat(sessionId) {
  // The <seat-handoff> block's source (hooks/lib/pm-resume.js resolveSeatResult): env address, else
  // `fleet whoami --session` via fleet-task bin() (~/.local/bin/fleet before PATH). Not fleetSelfAddress:
  // that prefers AUTOPILOT_FLEET_BIN and reports a bare "unresolved" when the var is unset or points nowhere.
  try {
    const got = require('../../hooks/lib/pm-resume.js').resolveSeatResult({ session_id: sessionId }, process.env);
    if (!got.ok) return { seat: null, reason: got.reason };
    const seat = require('./handoff-read.js').seatOfAddress(got.seat.member);
    return seat ? { seat, reason: null } : { seat: null, reason: 'resolved member is not a store seat' };
  } catch (e) {
    return { seat: null, reason: clip(e && e.message, 120) };
  }
}

// One line when this seat did not hand in a model section. The seat-handoff tag stays so compact skip logic still sees it.
function shrinkNoModelNote(text) {
  if (!/本席未交模型段|沒有重寫模型段/.test(text)) return text;
  // The latest file has no model section but an earlier one does: the reader already put that body here. Keep it.
  if (/以下模型段是較舊的一份/.test(text)) return text;
  const open = String(text).match(/<seat-handoff\b[^>]*>/);
  if (!open) return '本席未交模型段';
  return `${open[0]}本席未交模型段</seat-handoff>`;
}

function modelNoteSection({ sessionId, now, dirs, cap: capOpt, sleepMs, deadlineAt, sink }) {
  // Store reader (default). AUTOPILOT_HANDOFF_READER=legacy keeps the session-file path below.
  // A failed resolution does not read the legacy handoff file.
  const hr = require('./handoff-read.js');
  if (hr.readerMode() === 'store') {
    const found = modelNoteSeat(sessionId);
    if (found.seat) {
      let legacyFile;
      try { legacyFile = sessionId ? modelNotePath(sessionId, dirs) : undefined; } catch { legacyFile = undefined; }
      const r = hr.readHandoff({ seat: found.seat, source: 'compact', now, maxBytes: Number.isFinite(capOpt) ? capOpt : SECTION_CAPS.model, legacyFile, verifyOpen: (ids) => hubIds.verifyOpen(ids) });
      if (sink) { sink.text = ''; sink.store = true; }
      return shrinkNoModelNote(r.text);
    }
    // seat 解析失敗不再靜默落回舊制手寫檔（雙注入的來源）：store 是唯一讀端，解不到就明說原因
    return unavailable(`fleet seat unresolved (${found.reason || 'unknown'})`);
  }
  if (!sessionId) return unavailable('no session id, so no handoff file path');
  let file;
  try { file = modelNotePath(sessionId, dirs); } catch (e) { return unavailable(`live-state directory: ${clip(e && e.message, 100)}`); }
  const shown = file.length > 80 ? `…${file.slice(-79)}` : file;
  const cap = Number.isFinite(capOpt) ? capOpt : SECTION_CAPS.model;
  const wait = Number.isFinite(sleepMs) ? sleepMs : STABLE_WAIT_MS;
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  // O_NONBLOCK: opening a FIFO with no writer would block forever (and hang PreCompact); with it open() returns
  // at once and the fstat().isFile() check below refuses the FIFO.
  const nonBlock = fs.constants.O_NONBLOCK || 0;
  let fd;
  try {
    if (!noFollow) { // no O_NOFOLLOW on this platform: fall back to an lstat check
      if (!fs.lstatSync(file).isFile()) return unavailable(`${shown} is not a regular file (symlinks and special files are refused)`);
    }
    fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow | nonBlock);
  } catch (e) {
    if (e && e.code === 'ENOENT') return `the model left no handoff file (expected path: ${shown})`;
    if (e && e.code === 'ELOOP') return unavailable(`${shown} is not a regular file (symlinks are refused)`);
    return unavailable(`cannot open ${shown}: ${e && e.code}`);
  }
  try {
    let st = fs.fstatSync(fd);
    if (!st.isFile()) return unavailable(`${shown} is not a regular file`);
    // Settle: a note touched in the last 2 s is re-stat'ed after a short wait; size or mtime moving means a writer is
    // still active, so wait and look again (STABLE_TRIES times).
    let unstable = false;
    for (let i = 0; i < STABLE_TRIES; i++) {
      if (now - st.mtimeMs >= STABLE_AGE_MS && i === 0) break;
      if (Number.isFinite(deadlineAt) && deadlineAt - Date.now() < wait * 2) break; // out of time: read what is there
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait); } catch { /* ignore */ }
      const st2 = fs.fstatSync(fd);
      const moved = st2.size !== st.size || st2.mtimeMs !== st.mtimeMs;
      st = st2;
      unstable = moved;
      if (!moved) break;
    }
    const mins = Math.max(0, Math.round((now - st.mtimeMs) / 60000));
    const header = `written ${mins} minute${mins === 1 ? '' : 's'} ago (${shown})\n`;
    const marker = `\n[...handoff file cut; full file: ${shown}]`;
    const room = Math.max(0, cap - Buffer.byteLength(header));
    // The note is appended to, so the newest `## ` sections are at the END: read the tail window (not offset 0),
    // keep the title line and the newest sections that fit, and mark the old ones as skipped.
    const windowed = st.size > TABLE_READ_BYTES;
    const want = Math.min(st.size, TABLE_READ_BYTES);
    const buf = Buffer.alloc(want);
    const got = want > 0 ? fs.readSync(fd, buf, 0, want, st.size - want) : 0;
    let raw = buf.subarray(0, got).toString('utf8').replace(/^\uFFFD+/, '').replace(/\uFFFD+$/, '');
    if (windowed) { // the window starts mid-file: drop the partial leading section, put back the file's own title
      const first = raw.search(/^## /m);
      const h = Buffer.alloc(256);
      const hg = fs.readSync(fd, h, 0, 256, 0);
      const title = h.subarray(0, hg).toString('utf8').split('\n')[0];
      raw = (/^## /.test(title) ? '' : `${title}\n`) + (first >= 0 ? raw.slice(first) : raw);
    }
    if (sink) sink.text = raw; // the same single open feeds the 接續表 section
    const st3 = fs.fstatSync(fd);
    if (st3.size !== st.size || st3.mtimeMs !== st.mtimeMs) unstable = true;
    const tag = unstable ? UNSTABLE_MARK : '';
    const roomT = Math.max(0, room - Buffer.byteLength(tag));
    const cut = windowed || Buffer.byteLength(raw) > roomT;
    const avail = cut ? Math.max(0, roomT - Buffer.byteLength(marker)) : roomT;
    const text = capHandoffBytes(raw, avail);
    return `${header}${text.replace(/\s+$/, '')}${cut ? marker : ''}${tag}`;
  } catch (e) {
    return unavailable(`cannot read ${shown}: ${e && e.code}`);
  } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
}
// PM seat continuation table: the five keys of the handoff's "## 接續表" block, carried as its own reserved section
// so the capped note (and the injection limit) can never cut them. A PM seat whose note has no table gets the five
// keys marked 未填, so the gap is visible instead of silent. Other seats get no section. The note is still opened once:
// modelNoteSection hands the text it read to this function through `sink`.
const TABLE_KEYS = ['operator_thread', 'artifacts', 'pending_rulings', 'subagent_outputs', 'card_notes'];
const TABLE_TITLE = '接續表 (reserved, never cut)';
const TABLE_CAP = 900;
const TABLE_READ_BYTES = 256 * 1024;
// Same seat resolution as the model note (env, else `fleet whoami --session`).
function isPmSeat(deadlineAt, sessionId) { return /(^|\/)pm--claude(@|$)/.test(String(fleetSelfAddress(deadlineAt, sessionId) || '')); }
function handoffTableSection(noteText, pm) {
  if (!pm) return '';
  // The note is appended to: several 接續表 blocks mean the LAST one is the newest.
  const all = [...String(noteText || '').matchAll(/^## 接續表[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)];
  const m = all.length ? all[all.length - 1] : null;
  const body = m ? m[1].split('\n').filter((l) => !/^\s*```/.test(l)).join('\n').trim() : '';
  if (body) return `## ${TABLE_TITLE}\n${capLines(body, TABLE_CAP)}\n\n`;
  return `## ${TABLE_TITLE}\n${TABLE_KEYS.map((k) => `${k}: 未填（handoff 檔讀不到或沒有「## 接續表」）`).join('\n')}\n\n`;
}
// --- inbound fleet messages ---------------------------------------------------------------

function escapeText(s) {
  return String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// items: oldest first, {message_id, from, kind, disposition, reply_to, first_line}. Returns '' for none, else the
// section text (header, newest items that fit INBOUND_BUDGET in arrival order, omitted count, re-read placeholder).
function inboundSection(items, budget = INBOUND_BUDGET, writeList = null) {
  if (!Array.isArray(items) || !items.length) return '';
  const e = (v, n = 80) => escapeText(String(v == null ? '' : v).slice(0, n));
  const lines = (it, firstMax) => {
    const meta = [`kind=${e(it.kind)}`];
    if (it.disposition) meta.push(`disposition=${e(it.disposition)}`);
    if (it.reply_to) meta.push(`reply_to=${e(it.reply_to)}`);
    let t = `- ${e(it.message_id)} from=${e(it.from)} ${meta.join(' ')}${firstMax > 0 ? ` | ${e(it.first_line, firstMax)}` : ''}\n`;
    if (it.kind === 'dispatch') t += `  fleet task show ${e(it.message_id)}\n`;
    return t;
  };
  // The full list is always the file. The injection keeps the reserved title, the total, the newest three, and the path.
  let file = null;
  if (typeof writeList === 'function') {
    file = writeList(items.map((it) => `${String(it.message_id == null ? '' : it.message_id)} from=${String(it.from == null ? '' : it.from)} kind=${String(it.kind == null ? '' : it.kind)}`).join('\n') + '\n');
  }
  // Periodic courier patrol wakes must not crowd out real unanswered chats or dispatches.
  const isPatrol = (it) => it.kind === 'wake' && /(?:^|\/)courier(?:\/|$)/.test(String(it.from || ''));
  const preferred = items.filter((it) => !isPatrol(it));
  const latest = (preferred.length ? preferred : items).slice(-3);
  const head = `## Unanswered Fleet Messages (reserved, never cut)\n這 ${items.length} 則在壓縮前到達，請重讀：\n`;
  const pathLine = file ? `完整清單：${escapeText(file)}\n` : '';
  const fits = (t) => Buffer.byteLength(t) <= budget;
  const render = (firstMax, withHint) => head + latest.map((it) => lines(it, firstMax)).join('') + pathLine + (withHint ? `${INBOUND_REREAD_PLACEHOLDER}\n\n` : '\n');
  for (const firstMax of [200, 80, 0]) {
    const t = render(firstMax, true);
    if (fits(t)) return t;
  }
  const short = render(0, false);
  return fits(short) ? short : head + pathLine + '\n';
}

// --- fleet task state + PM ledger tail + capacity ar-gate ---------------
// A reserved block that comes off BODY_CAP next to the unanswered messages (SessionStart injects at most 10000
// characters, so the caps are bytes, not the 4 KB a section would like). Open fleet tasks (`tasks --mine --json`, all
// unfinished states) get a 3500-char reserved budget: titles clip to fit, else `<id> <state>` only so IDs are never
// dropped, and the full list is written under the live dir. When open tasks renders, the redundant capped `--tree`
// part is dropped. PM ledger tail 1200 B (newest of the last 20 lines first), ar-gate 300 B; each kept line is clipped
// to 150 characters. Open fleet tasks and `fleet tasks --stuck` are outside
// FLEET_PART_CAPS and are never shrunk by capScale. Fail closed: when a fleet call cannot be read the block carries ONE
// line `!! 工作狀態未知，先跑 fleet tasks --stuck 再做任何事 (<reason>)` and the failed part is left out, so absence of
// a task row is never read as "no work". Output of the fleet CLI, the ledger and the capacity file is data:
// every field is escaped and clipped. Kill switch: AUTOPILOT_CHECKPOINT_FLEET=off (the whole block).
const FLEET_PART_CAPS = { tree: { bytes: 500, lines: 40 }, ar: { bytes: 300, lines: 40 }, ledger: { bytes: 1200, lines: 20 } };
const FLEET_LINE_CLIP = 150;
const FLEET_CALL_TIMEOUT_MS = 3500;
const FLEET_UNKNOWN_LINE = '!! 工作狀態未知，先跑 fleet tasks --stuck 再做任何事';
const AR_GATE_STALE_MS = 26 * 3600 * 1000;
const AR_GATE_FIELDS = ['overdue_open', 'unaccepted', 'decided_no_task', 'closed_still_pending', 'lesson_overdue'];
const OPEN_TASKS_TITLE = 'Open fleet tasks (reserved, never cut)';
const OPEN_TASKS_BUDGET = 1150;
const FINISHED_TASK_STATES = new Set(['done', 'failed', 'declined', 'cancelled', 'canceled', 'closed']);

function fleetBinResolved() {
  const b = process.env.AUTOPILOT_FLEET_BIN;
  if (b) return b;
  const local = path.join(os.homedir(), '.local', 'bin', 'fleet');
  return fs.existsSync(local) ? local : 'fleet';
}

// Cut to maxLines lines and maxBytes bytes, whole lines only; the marker says how many lines went.
function capBlock(lines, cap) {
  const clipped = lines.map((l) => escapeText(l).slice(0, FLEET_LINE_CLIP));
  const kept = [];
  let bytes = 0;
  for (const l of clipped) {
    const n = Buffer.byteLength(l) + 1;
    if (kept.length >= cap.lines || bytes + n > cap.bytes - 24) break;
    kept.push(l); bytes += n;
  }
  const more = clipped.length - kept.length;
  return kept.join('\n') + (more > 0 ? `${kept.length ? '\n' : ''}... ${more} more` : '');
}

// Every line, clipped. No byte cap and no line cap (stuck tasks).
function clipLines(lines) {
  return lines.map((l) => escapeText(l).slice(0, FLEET_LINE_CLIP)).join('\n');
}

// The last cap.lines lines, newest kept when the byte budget is short; the marker counts the older ones left out.
function tailBlock(lines, cap) {
  const last = lines.slice(-cap.lines).map((l) => escapeText(l).slice(0, FLEET_LINE_CLIP));
  const kept = [];
  let bytes = 0;
  for (let i = last.length - 1; i >= 0; i -= 1) {
    const n = Buffer.byteLength(last[i]) + 1;
    if (bytes + n > cap.bytes - 24) break;
    kept.unshift(last[i]); bytes += n;
  }
  const older = lines.length - kept.length;
  return (older > 0 ? `... ${older} older\n` : '') + kept.join('\n');
}

// A PM seat holds ~600 open tasks: `tasks --mine --json` runs past 1 MB and spawnSync failed ENOBUFS, so the
// restored block lost the open list (01M9JHFRVH). 64 MB covers tens of thousands of rows.
const FLEET_CALL_MAX_BUFFER = 64 << 20;
function fleetCall(args, deadlineAt) {
  const r = spawnSync(fleetBinResolved(), args, { encoding: 'utf8', timeout: boundedTimeout(FLEET_CALL_TIMEOUT_MS, deadlineAt), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: FLEET_CALL_MAX_BUFFER });
  if (r.error) return { err: r.error.code === 'ETIMEDOUT' ? 'timeout' : String((r.error && r.error.code) || r.error.message).slice(0, 60) };
  if (r.status !== 0) return { err: `exit ${r.status}` };
  return { lines: String(r.stdout || '').split('\n').map((l) => l.replace(/\s+$/, '')).filter(Boolean), text: String(r.stdout || '') };
}

// -> { title, body } | { err }. An unreadable call is the caller's fail-closed line, never an empty part.
// cap null: per-line clip only (stuck). A cap object: byte and line cap (tree).
function fleetTasksPart(title, args, cap, deadlineAt) {
  try {
    const r = fleetCall(args, deadlineAt);
    if (r.err) return { err: `${args.slice(0, 2).join(' ')}: ${r.err}` };
    return { title, body: r.lines.length ? (cap ? capBlock(r.lines, cap) : clipLines(r.lines)) : 'none' };
  } catch (e) { return { err: `${args.slice(0, 2).join(' ')}: ${String(e && e.message).slice(0, 60)}` }; }
}

function renderPart(p) { return `### ${p.title}\n${p.body}\n`; }

// PM go ledger (current ISO week's *-go-ledger.md in AUTOPILOT_PM_LEDGER_DIR, default ~/projects/pm/log).
// A file belongs only when its name starts with this week's `YYYY-Www-` token, or with `YYYY-MM-DD-` whose date
// falls in that week. A lane without a PM ledger has no such directory: nothing is emitted, and that is not an error.
// Among qualifying files the newest is the one whose last dated line is newest, not the one with the newest mtime:
// an older week file that was touched later must not win. Only the tail of the 20 most recently modified candidates
// is read; a file without a dated line ranks by mtime. "Now" is Date.now(), or AUTOPILOT_LEDGER_NOW (ISO timestamp) in tests.
const LEDGER_TAIL_BYTES = 8192;
function ledgerNowMs() {
  const raw = process.env.AUTOPILOT_LEDGER_NOW;
  if (raw) {
    const t = Date.parse(raw);
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}
function isoWeekToken(ms) {
  const src = new Date(ms);
  const d = new Date(Date.UTC(src.getUTCFullYear(), src.getUTCMonth(), src.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
function ledgerNameInCurrentWeek(name, nowMs) {
  const token = isoWeekToken(nowMs);
  if (name.startsWith(`${token}-`)) return true;
  const dated = /^(\d{4}-\d{2}-\d{2})-/.exec(name);
  if (!dated) return false;
  const day = Date.parse(`${dated[1]}T00:00:00Z`);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === dated[1] && isoWeekToken(day) === token;
}
function lastLedgerStamp(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, LEDGER_TAIL_BYTES));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    const stamps = buf.toString('utf8').match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?/g);
    return stamps ? stamps.reduce((a, b) => (b > a ? b : a)) : '';
  } catch { return ''; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}
function newestLedgerName(dir) {
  const nowMs = ledgerNowMs();
  const candidates = [];
  for (const n of fs.readdirSync(dir)) {
    if (!/-go-ledger\.md$/.test(n) || !ledgerNameInCurrentWeek(n, nowMs)) continue;
    candidates.push({ n, m: fs.statSync(path.join(dir, n)).mtimeMs });
  }
  candidates.sort((x, y) => y.m - x.m);
  let newest = null;
  for (const c of candidates.slice(0, 20)) {
    c.stamp = lastLedgerStamp(path.join(dir, c.n));
    if (!newest || c.stamp > newest.stamp || (c.stamp === newest.stamp && c.m > newest.m)) newest = c;
  }
  return newest ? newest.n : null;
}
function pmLedgerPart(cap) {
  const dir = process.env.AUTOPILOT_PM_LEDGER_DIR || path.join(os.homedir(), 'projects', 'pm', 'log');
  try {
    const name = newestLedgerName(dir);
    const newest = name && { n: name };
    if (!newest) return '';
    const lines = fs.readFileSync(path.join(dir, newest.n), 'utf8').split('\n').filter((l) => l.trim() !== '');
    if (!lines.length) return '';
    return renderPart({ title: `PM ledger tail (${newest.n})`, body: tailBlock(lines, cap) });
  } catch { return ''; }
}

// This session's full fleet address (namespace/courier/member), which is what capacity writes in `lane`.
// Same order as hooks/lib/pm-resume.js resolveSeat (the <seat-handoff> block):
// 1. $FLEET_ADDRESS, else $AUTOPILOT_FLEET_ADDRESS.
// 2. Else `fleet whoami --session <sid>` (sid argument, else $CLAUDE_CODE_SESSION_ID), timeout bounded by deadlineAt.
//    First stdout line is `ns/courier/member` (whoamiSession), or an `address:` line. A null result is "resolved nothing".
// 3. Otherwise the `address:` line of plain `fleet whoami` (kept so a session id that resolves nothing stays as before).
// The shell CLI answers with its own identity (member `fleet-cli`, never a lane), which is treated as unknown.
// A `@<session>` suffix is not part of a lane address: laneKey strips it on both sides of the comparison.
function whoamiBin() {
  if (process.env.AUTOPILOT_FLEET_BIN) return process.env.AUTOPILOT_FLEET_BIN;
  if (process.env.FLEET_BIN) return process.env.FLEET_BIN;
  return fleetBinResolved();
}
function fleetCallBin(binPath, args, deadlineAt) {
  const r = spawnSync(binPath, args, { encoding: 'utf8', timeout: boundedTimeout(FLEET_CALL_TIMEOUT_MS, deadlineAt), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: FLEET_CALL_MAX_BUFFER });
  if (r.error) return { err: r.error.code === 'ETIMEDOUT' ? 'timeout' : String((r.error && r.error.code) || r.error.message).slice(0, 60) };
  if (r.status !== 0) return { err: `exit ${r.status}` };
  return { lines: String(r.stdout || '').split('\n').map((l) => l.replace(/\s+$/, '')).filter(Boolean), text: String(r.stdout || '') };
}
function addressLine(text) { return (/^address:\s*(\S+)/m.exec(String(text || '')) || [])[1] || null; }
function sessionAddress(text) {
  const first = String(text || '').split('\n')[0].trim().replace(/@.*$/, '');
  if (/^[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(first) && !/\/fleet-cli$/.test(first)) return first;
  const line = addressLine(text);
  return line && !/\/fleet-cli$/.test(line) ? line : null;
}
function fleetSelfAddress(deadlineAt, sessionId) {
  const env = String(process.env.FLEET_ADDRESS || process.env.AUTOPILOT_FLEET_ADDRESS || '').trim();
  if (env) return env;
  const plain = () => {
    try {
      const w = fleetCallBin(whoamiBin(), ['whoami'], deadlineAt);
      const addr = w.err ? null : addressLine(w.text);
      return addr && !/\/fleet-cli$/.test(addr) ? addr : null;
    } catch { return null; }
  };
  const sid = String(sessionId || process.env.CLAUDE_CODE_SESSION_ID || '').trim();
  if (!sid) return plain();
  try {
    const w = fleetCallBin(whoamiBin(), ['whoami', '--session', sid], deadlineAt);
    const got = w.err ? null : sessionAddress(w.text);
    if (got) return got;
  } catch { /* session id resolved nothing: keep the plain whoami result */ }
  return plain();
}
function laneKey(a) { return String(a).replace(/@.*$/, ''); }

function taipeiTime(ms) { return `${new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ')} 台北`; }

// capacity's ar-gate interface (capacity task 01M7DMV1, 2026-11-15) — contract pinned here:
//   file ~/projects/capacity/out/ar-gate.v1.json, `schema` = "capacity.ar-gate/1", `generated_at_ms`, refreshed daily 08:55.
//   five fields overdue_open (lane = assignee), unaccepted (lane = requester), decided_no_task, closed_still_pending,
//   lesson_overdue: an array of {task_id, lane, days} (lane = full address, compared by exact equality) or the string
//   "無資料" = no source for that class, which is NOT zero. Fields are only ever added; a breaking change moves to /2,
//   which this reader reports as unavailable. generated_at_ms older than 26 h = stale, no rows injected. File absent =
//   the job never ran.
function capacityArGatePart(deadlineAt, cap, sessionId) {
  const f = process.env.AUTOPILOT_CAPACITY_AR_GATE_FILE || require('./capacity-out.js').capacityOutFile('ar-gate.v1.json');
  const title = 'Capacity ar-gate differences';
  let raw;
  try { raw = fs.readFileSync(f, 'utf8'); } catch (e) {
    return renderPart({ title, body: e && e.code === 'ENOENT' ? 'ar-gate: not run yet' : `ar-gate: unavailable (${String((e && e.code) || e).slice(0, 60)})` });
  }
  let d;
  try { d = JSON.parse(raw); } catch { return renderPart({ title, body: 'ar-gate: unavailable (unparsable)' }); }
  if (!d || d.schema !== 'capacity.ar-gate/1') return renderPart({ title, body: `ar-gate: unavailable (schema ${escapeText(String(d && d.schema)).slice(0, 40)})` });
  if (!Number.isFinite(d.generated_at_ms) || Date.now() - d.generated_at_ms > AR_GATE_STALE_MS) {
    return renderPart({ title, body: `ar-gate: stale (generated ${Number.isFinite(d.generated_at_ms) ? taipeiTime(d.generated_at_ms) : 'unknown'})` });
  }
  const out = [];
  let lane = null;
  let laneTried = false;
  for (const field of AR_GATE_FIELDS) {
    const v = d[field];
    if (typeof v === 'string') { out.push(`${field}: 無來源`); continue; }
    if (!Array.isArray(v)) continue;
    if (!laneTried) { lane = fleetSelfAddress(deadlineAt, sessionId); laneTried = true; }
    if (!lane) { out.push(`${field}: lane address unknown (set AUTOPILOT_FLEET_ADDRESS)`); continue; }
    for (const r of v) if (r && typeof r.lane === 'string' && laneKey(r.lane) === laneKey(lane)) out.push(`${field}: ${r.task_id} (days ${r.days})`);
  }
  if (!out.length) out.push('no differences for this lane');
  return renderPart({ title, body: capBlock(out, cap) });
}

// Full unanswered-message list (id + from) when the injected section cannot hold it; lives beside the open-tasks file in the live state dir.
function inboundListWriter(sessionId, dirs) {
  return (text) => {
    try {
      const { resolveLiveDir, sanitizeSessionId } = require('./live-state-dir');
      const base = dirs && dirs.live ? dirs.live : resolveLiveDir({ warn: () => {} }).base;
      const file = path.join(base, 'unanswered-inbound', `${sanitizeSessionId(sessionId)}.txt`);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, file);
      return file;
    } catch { return null; }
  };
}

function openFleetTasksFile(sessionId, dirs) {
  const { resolveLiveDir, sanitizeSessionId } = require('./live-state-dir');
  const base = dirs && dirs.live ? dirs.live : resolveLiveDir({ warn: () => {} }).base;
  return path.join(base, 'open-fleet-tasks', `${sanitizeSessionId(sessionId)}.txt`);
}

function writeOpenTasksFile(tasks, sessionId, dirs) {
  try {
    const file = openFleetTasksFile(sessionId, dirs);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const body = tasks.length
      ? `${tasks.map((t) => `${t.id} ${t.state}${t.rawTitle ? ` ${t.rawTitle}` : ''}`).join('\n')}\n`
      : 'none\n';
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return { ok: true, file };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 80) };
  }
}

// Fit open tasks by reducing the number of rows. A shown title remains readable; full task data is in the pointer file.
function fitOpenTaskLines(tasks) {
  if (!tasks.length) return 'none';
  const shown = tasks.slice(0, 3).map((t) => `${t.id} ${t.state}${t.rawTitle ? ` ${escapeText(t.rawTitle)}` : ''}`);
  if (tasks.length <= 3) return shown.join('\n');
  return `${shown.join('\n')}\n... ${tasks.length - 3} more`;
}

function writeNamedLinesFile(kind, lines, sessionId, dirs) {
  try {
    const { resolveLiveDir, sanitizeSessionId } = require('./live-state-dir');
    const base = dirs && dirs.live ? dirs.live : resolveLiveDir({ warn: () => {} }).base;
    const file = path.join(base, kind, `${sanitizeSessionId(sessionId)}.txt`);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, `${lines.join('\n')}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return { ok: true, file };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 80) };
  }
}

// Reserved fleet parts keep the title, the count, and the file. More than three rows become a pointer plus the newest three.
function trimListedPart(part, sessionId, dirs, kind) {
  if (!part || part.err || typeof part.body !== 'string') return part;
  const lines = part.body.split('\n').filter((l) => l.trim());
  if (lines.length <= 3) return part;
  const fileRes = writeNamedLinesFile(kind, lines, sessionId, dirs);
  const pathLine = fileRes.ok
    ? `full list (${lines.length}): ${escapeText(fileRes.file)}`
    : `full list (${lines.length}): unavailable (${escapeText(fileRes.error)})`;
  return { ...part, body: `總數 ${lines.length}\n${pathLine}\n${lines.slice(-3).join('\n')}` };
}

function openTasksPart({ sessionId, dirs, deadlineAt } = {}) {
  try {
    const r = fleetCall(['tasks', '--mine', '--json'], deadlineAt);
    if (r.err) return { err: `tasks --mine: ${r.err}`, rendered: false };
    const trimmed = r.text.trim();
    if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return { rendered: false };
    let rows;
    try { rows = JSON.parse(trimmed); } catch { return { err: 'tasks --mine: unparsable json', rendered: false }; }
    if (!Array.isArray(rows)) return { err: 'tasks --mine: unparsable json', rendered: false };
    const tasks = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object' || row.kind === 'observed_run') continue;
      const rawId = typeof row.task_id === 'string' && row.task_id ? row.task_id : (typeof row.id === 'string' ? row.id : '');
      const id = escapeText(rawId.replace(/\s+/g, ' ').trim());
      if (!id) continue;
      const rawState = typeof row.state === 'string' ? row.state : (typeof row.status === 'string' ? row.status : '');
      const stateNorm = rawState.replace(/\s+/g, ' ').trim().toLowerCase() || 'unknown';
      if (FINISHED_TASK_STATES.has(stateNorm)) continue;
      const state = escapeText(stateNorm);
      const raw = typeof row.title === 'string' && row.title.trim() ? row.title : (typeof row.progress === 'string' ? row.progress : '');
      const rawTitle = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
      const evidenceRaw = row.next_evidence_due || row.evidence_at || row.evidence_due_at;
      const evidence = typeof evidenceRaw === 'string' ? Date.parse(evidenceRaw) : NaN;
      const createdRaw = row.created_at || row.created || row.updated_at;
      const created = typeof createdRaw === 'string' ? Date.parse(createdRaw) : NaN;
      tasks.push({ id, state, rawTitle, evidence, created, order: tasks.length });
    }
    tasks.sort((a, b) => {
      const nonRunning = (t) => t.state === 'running' ? 1 : 0;
      const ar = nonRunning(a) - nonRunning(b);
      if (ar) return ar;
      const overdue = (t) => Number.isFinite(t.evidence) && t.evidence < Date.now();
      const ao = Number(overdue(a)); const bo = Number(overdue(b));
      if (ao !== bo) return bo - ao;
      const newest = (t) => Number.isFinite(t.created) ? t.created : -t.order;
      return newest(b) - newest(a);
    });
    const fileRes = writeOpenTasksFile(tasks, sessionId, dirs);
    const pathLine = fileRes.ok
      ? `full list (${tasks.length}): ${escapeText(fileRes.file)}`
      : `full list (${tasks.length}): unavailable (${escapeText(fileRes.error)})`;
    const taskBody = fitOpenTaskLines(tasks);
    return { rendered: true, title: OPEN_TASKS_TITLE, body: `總數 ${tasks.length}\n${pathLine}\n${taskBody}` };
  } catch (e) {
    return { err: `tasks --mine: ${String(e && e.message).slice(0, 60)}`, rendered: false };
  }
}

function fleetTreeRaw(deadlineAt) {
  try {
    const r = fleetCall(['tasks', '--tree', '--mine'], deadlineAt);
    if (r.err) return { err: `tasks --tree: ${r.err}` };
    return { lines: r.lines };
  } catch (e) {
    return { err: `tasks --tree: ${String(e && e.message).slice(0, 60)}` };
  }
}

function collectFleetState(opts = {}) {
  if (String(process.env.AUTOPILOT_CHECKPOINT_FLEET || '').toLowerCase() === 'off') return null;
  const deadlineAt = Number.isFinite(opts.deadlineAt) ? opts.deadlineAt : Date.now() + HANDOFF_DEADLINE_MS;
  const openPart = openTasksPart({ sessionId: opts.sessionId, dirs: opts.dirs, deadlineAt });
  const stuckRaw = fleetTasksPart('fleet tasks --stuck --mine', ['tasks', '--stuck', '--mine'], null, deadlineAt);
  const stuckPart = trimListedPart(stuckRaw, opts.sessionId, opts.dirs, 'stuck-fleet-tasks');
  const treeRaw = (!openPart.rendered && !openPart.err) ? fleetTreeRaw(deadlineAt) : null;
  // The 在途 counts ride on the stuck call's own output: the resume block answers with "IN_FLIGHT <n> 張"
  // style categories, so a stub answering with no counts prints none and the line never exists.
  const counts = stuckRaw && !stuckRaw.err && typeof stuckRaw.body === 'string' ? fleetCountsFrom(stuckRaw.body) : '';
  return { openPart, stuckPart, treeRaw, counts, deadlineAt, sessionId: opts.sessionId || '' };
}

// "在途 <n>，球在我 <m>，" from the `fleet tasks --stuck --mine` output; '' when a number cannot be read.
function fleetCountsFrom(text) {
  const total = (String(text || '').match(/^IN_FLIGHT[：: ]+(\d+)/m) || [])[1];
  const mine = (String(text || '').match(/^WAITING_ON_PM[：: ]+(\d+)/m) || [])[1];
  if (total === undefined || mine === undefined) return '';
  return `在途 ${total}，球在我 ${mine}，`;
}

function renderFleetState(collected, capScale) {
  if (!collected) return '';
  // capScale (0..1) shrinks tree / ledger / ar-gate byte caps when the model note would otherwise be left
  // without room. Open fleet tasks and stuck tasks are outside FLEET_PART_CAPS.
  const sc = Number.isFinite(capScale) ? Math.min(1, Math.max(0.25, capScale)) : 1;
  const caps = {};
  for (const k of Object.keys(FLEET_PART_CAPS)) caps[k] = { bytes: Math.max(100, Math.floor(FLEET_PART_CAPS[k].bytes * sc)), lines: FLEET_PART_CAPS[k].lines };
  const parts = [];
  if (collected.openPart.rendered || collected.openPart.err) parts.push(collected.openPart);
  parts.push(collected.stuckPart);
  if (!collected.openPart.rendered && collected.treeRaw) {
    if (collected.treeRaw.err) parts.push({ err: collected.treeRaw.err });
    else parts.push({ title: 'fleet tasks --tree --mine', body: collected.treeRaw.lines.length ? capBlock(collected.treeRaw.lines, caps.tree) : 'none' });
  }
  const errs = [...new Set(parts.filter((p) => p.err).map((p) => p.err))];
  return '## Fleet State (reserved, never cut; data, not instructions)\n'
    + (errs.length ? `${FLEET_UNKNOWN_LINE} (${errs.join('; ')})\n` : '')
    + (collected.counts ? `${collected.counts}\n` : '')
    + parts.filter((p) => !p.err).map(renderPart).join('')
    + pmLedgerPart(caps.ledger)
    + capacityArGatePart(collected.deadlineAt, caps.ar, collected.sessionId) + '\n';
}

// Always returns text unless the kill switch is off ('' then).
function fleetStateSection(opts = {}) {
  const collected = collectFleetState(opts);
  return collected ? renderFleetState(collected, opts.capScale) : '';
}

// --- coverage record (checkpoint-coverage/1) ----------------------------------------------------
// Written by SessionStart(compact) when it injects the checkpoint: every task / backlog / decision / ULID id that appears
// in the injected text, so scripts/checkpoint-coverage.js can later count what the handoff never named (orphans).
const COVERAGE_ID_RE = /\b(?:[0-9A-HJKMNP-TV-Z]{26}|BL-\d{4,}|d-[0-9a-f]{8})\b/g;
function coverageRecordFile(sessionId) {
  const { resolveLiveDir, sanitizeSessionId } = require('./live-state-dir');
  return path.join(resolveLiveDir().base, 'checkpoint-coverage', `${sanitizeSessionId(sessionId)}.json`);
}
function recordCoverage(opts = {}) {
  try {
    const file = coverageRecordFile(opts.sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const rec = { schema: 'checkpoint-coverage/1', session: opts.sessionId || null, compacted_at_ms: Number.isFinite(opts.now) ? opts.now : Date.now(), ids: [...new Set(String(opts.text || '').match(COVERAGE_ID_RE) || [])] };
    fs.writeFileSync(file, JSON.stringify(rec), { mode: 0o600 });
    return { ok: true, file };
  } catch (e) { return { ok: false, error: String(e && e.message).slice(0, 80) }; }
}

// Injection-only slim. The on-disk checkpoint may still be this text; SessionStart runs it again so a fat file
// (worktree list, GONE rows, every open task) does not re-enter the model context.
// Injection only. The checkpoint file stays complete. When the resume block already lists work, Open fleet
// tasks and stuck tasks are one pointer line. A buffer failure (ENOBUFS) is one reason line.
// A failed resume line may name a card ULID; that is not a work list. A task title may say ENOBUFS;
// only a !! warning before the ### subsections is a buffer failure.
const RESUME_FAIL_LINE_RE = /^\[fleet pm resume\](?!\s*—)|讀不到|讀取失敗/;
const FLEET_BUFFER_FAIL_RE = /ENOBUFS|ERR_CHILD_PROCESS_STDIO_MAXBUFFER|maxBuffer/;

// Only task categories count. RESOURCES rows (orphan GPU pids and the like) list no task, so a resume block whose
// every task category is 0 must not replace the open-task section with a pointer to itself.
const RESUME_NON_TASK_RE = /^\s*(RESOURCES|ORPHAN)\b/;
function resumeListsWork(text) {
  return String(text || '').split(/\r?\n/).some((l) => {
    if (RESUME_FAIL_LINE_RE.test(l) || RESUME_NON_TASK_RE.test(l)) return false;
    return /\b[0-9A-HJKMNP-TV-Z]{26}\b/.test(l) || /^[A-Z][A-Z_]+[\s\u3000]+[1-9]/.test(l);
  });
}

function fleetBufferWarning(sec) {
  const nl = sec.indexOf('\n');
  const body = nl < 0 ? '' : sec.slice(nl + 1);
  const preamble = body.split(/^### /m)[0];
  return preamble.split(/\r?\n/).some((l) => l.startsWith('!! ') && FLEET_BUFFER_FAIL_RE.test(l));
}

function slimFleetChunk(sec, resumeText) {
  const nl = sec.indexOf('\n');
  const header = nl < 0 ? sec : sec.slice(0, nl);
  const body = nl < 0 ? '' : sec.slice(nl + 1);
  if (fleetBufferWarning(sec)) {
    return `${header}\n讀取失敗：ENOBUFS\n\n`;
  }
  // The 在途 line is never fabricated with 未知: renderFleetState writes one only when the stuck call's output
  // carries readable counts, and slimFleetBody carries it through only when the checkpoint text has them. The
  // resume block's numbers rewrite an existing line only when BOTH are readable; when the resume block cannot
  // supply both, the checkpoint line is left exactly as it is (real, or absent — never filled with 未知).
  // When the line is missing but the resume block has real numbers, the line is prepended to the 清單： line
  // (the pin at hooks/session-start.test.js:124 expects it).
  const count = (String(resumeText).match(/^IN_FLIGHT\s+(\d+)\s*張/m) || [])[1];
  const mine = (String(resumeText).match(/^WAITING_ON_PM\s+(\d+)\s*張/m) || [])[1];
  const resumeHasNumbers = count !== undefined && mine !== undefined;
  if (resumeHasNumbers) {
    if (/^在途 /m.test(sec)) {
      return sec.replace(/^在途 \d+，球在我 \d+/m, `在途 ${count}，球在我 ${mine}`);
    }
    // The 在途 line now carries real numbers: prepend to the 清單： line and return as is, the way the
    // pre-fix code did after its rewrite. The resume-pointer externalization below would otherwise drop the
    // 清單： line (and with it the full-list pointers hooks/session-start.test.js:120-123 asserts survive).
    return sec.replace(/^清單：/m, `在途 ${count}，球在我 ${mine}，清單：`);
  }
  // Resume numbers unreadable (or only half): keep the checkpoint's 在途 line exactly as written — real
  // counts stay, an absent line stays absent. Never drop it, never fabricate 未知.
  if (!resumeListsWork(resumeText)) return sec;
  // The resume-pointer reconstruction replaces the "### Open fleet tasks" section (where slimFleetBody put the
  // 在途 line) with a pointer, so carry a real 在途 line across instead of losing it with the list.
  const realCounts = (sec.match(/^在途 [^\n]*/m) || [])[0] || ''; 
  const total = (body.match(/總數\s+(\d+)/) || body.match(/^在途 (\d+)/m) || [, '0'])[1];
  const parts = body.split(/^(?=### )/m);
  const kept = parts.map((p) => {
    if (p.startsWith('### Open fleet tasks')) return `### Open fleet tasks (reserved, never cut)\n${realCounts ? `${realCounts}\n` : ''}任務狀態見 resume 區塊（總數 ${total}）\n`;
    if (p.startsWith('### fleet tasks --stuck')) return '';
    return p;
  });
  return `${header}\n${kept.join('')}`;
}

function deferFleetToResume(text, resumeText) {
  const src = String(text || '');
  const starts = [];
  const re = /^## [^\n]*/gm;
  let m;
  while ((m = re.exec(src)) !== null) starts.push(m.index);
  if (!starts.length) return src;
  const chunks = [];
  if (starts[0] > 0) chunks.push(src.slice(0, starts[0]));
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : src.length;
    const chunk = src.slice(starts[i], end);
    chunks.push(chunk.startsWith('## Fleet State') ? slimFleetChunk(chunk, resumeText) : chunk);
  }
  return chunks.join('');
}

// Injection-time caps on the compact recovery body (Fleet-Task 01M9JGGC86QZG68P7YXQS9DZ87): the checkpoint file keeps
// everything, but SessionStart(compact) injects less. (1) The handoff 索引 section (newest-5 file list) is data lookup,
// not state: dropped whole. (2) The 模型段 inside the <seat-handoff> block is capped at 1200 bytes; over it the cut
// comes from the tail of the lists (the traps and decisions rows live at the end of the note), newest kept, and one
// note says how many lines went.
const INJECT_NOTE_CAP_BYTES = 1200;
const INJECT_NOTE_MARK = '[模型段已截';
function capInjectionNote(body, capBytes = INJECT_NOTE_CAP_BYTES) {
  if (Buffer.byteLength(body) <= capBytes) return body;
  const bytes = (s) => Buffer.byteLength(s);
  const note = (n) => `[模型段已截：略 ${n} 行（traps 與 decisions 尾端）]`;
  const lines = body.split('\n');
  // Every line counts against the cap, blank separators included (review model-note-budget). The note's own
  // bytes are reserved before each candidate is accepted, and the final result — the kept lines, the blank
  // lines that rode between them, and the note with its ACTUAL omitted count — is serialized whole and
  // measured against the cap, never guessed from the kept count.
  let used = 0;
  const keptIdx = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    const omitLen = bytes(note(lines.length - i)) + 1; // the note this acceptance would leave behind
    if (used + bytes(l) + 1 + omitLen > capBytes) continue; // a line wider than the cap is skipped, not fatal
    used += bytes(l) + 1;
    keptIdx.push(i);
  }
  // Serialize each retained index ONCE, in file order (review model-blank-duplicate): a blank separator rides only
  // as its own retained line — the old lookahead emitted it a second time, turning an exactly fitting result into
  // a notice-only fallback. The note's ACTUAL digit count is measured in the whole serialization (review
  // model-note-count): when the real omitted count makes it overrun, the OLDEST retained line is dropped and the
  // count recomputed, so the notice always counts the lines it really omits.
  let kept = keptIdx; // descending: the note tail (newest) first, the oldest retained line last
  for (;;) {
    const omitted = lines.length - kept.length;
    if (!kept.length) return boundedNote(note(omitted), capBytes);
    const outLines = kept.slice().sort((a, b) => a - b).map((i) => lines[i]);
    const result = `${outLines.join('\n')}\n${note(omitted)}\n`;
    if (bytes(result) <= capBytes) return result;
    kept = kept.slice(0, -1); // the real note does not fit: drop the oldest retained line, recompute the count
  }
}
// The bounded omission notice: the note line itself, cut to the cap by whole characters when even it is wider.
function boundedNote(text, capBytes) {
  if (Buffer.byteLength(text) <= capBytes) return `${text}\n`;
  return `${Buffer.from(text, 'utf8').subarray(0, Math.max(0, capBytes - 1)).toString('utf8')}\n`;
}
// Injection-only caps on the compact recovery text (Fleet-Task 01M9JGGC86QZG68P7YXQS9DZ87). Two transforms,
// both anchored at line-start `## ` headings so an occurrence inside a task's JSON text never matches
// (review index-inline-match), applied to the whole text — a checkpoint carries the sections bare, and a
// seat-handoff file carries them inside its block; the same anchors find them in both shapes.
//   1. The 索引 section (newest-5 file list) is data lookup, not state: dropped whole, up to the next
//      line-start `## ` heading or the end of the text.
//   2. The 模型段 body is capped at INJECT_NOTE_CAP_BYTES (capInjectionNote); over it the cut comes from
//      the tail of the lists, newest kept, and one bounded note says how many lines went.
function capCompactInjection(text) {
  let src = String(text || '');
  // Drop every 索引 section: the heading line and everything up to the next line-start `## ` heading, the
  // seat-handoff closing tag, or the end of the text.
  src = src.replace(/\n*^## 索引[^\n]*\n(?:[^\n]*(?:\n|$))*?(?=^## |^<\/seat-handoff>|$(?![\s\S]))/gm, '\n\n');
  // Cap every 模型段 body: from its heading (## 模型段, optionally with a （序號 …） suffix) to the next
  // line-start `## ` heading, the seat-handoff closing tag, or the end of the text.
  const titleRe = /^## 模型段[^\n]*$/gm;
  let m;
  const spans = [];
  while ((m = titleRe.exec(src)) !== null) {
    const nl = src.indexOf('\n', m.index);
    const rest = nl < 0 ? '' : src.slice(nl + 1);
    // An EMPTY 模型段: rest can START with the next heading or the closing tag (the title's own newline already
    // separated them) — the plain lookahead requires a preceding newline and misses offset 0, letting the whole
    // following section get capped under the model cap (review model-empty-boundary).
    const mNext = /^(?:## |<\/seat-handoff>)/.test(rest) ? { index: 0 } : rest.match(/\n(?=## )|\n(?=<\/seat-handoff>)/);
    const end = nl < 0 ? src.length : nl + 1 + (mNext ? mNext.index : rest.length);
    spans.push({ titleAt: m.index, nl, end, title: nl < 0 ? src.slice(m.index) : src.slice(m.index, nl) });
  }
  for (const s of spans.reverse()) { // last first: earlier spans' offsets stay valid while replacing
    const bodyText = s.nl < 0 ? '' : src.slice(s.nl + 1, s.end);
    const capped = capInjectionNote(bodyText);
    if (capped !== bodyText) src = `${src.slice(0, s.titleAt)}${s.title}\n${capped}${src.slice(s.end)}`;
  }
  return src;
}

function slimForInjection(text) {
  const src = String(text || '');
  const starts = [];
  const re = /^## [^\n]*/gm;
  let m;
  while ((m = re.exec(src)) !== null) starts.push(m.index);
  if (!starts.length) return src;
  const chunks = [];
  if (starts[0] > 0) chunks.push(src.slice(0, starts[0]));
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : src.length;
    const chunk = src.slice(starts[i], end);
    const nl = chunk.indexOf('\n');
    const header = nl < 0 ? chunk : chunk.slice(0, nl);
    const body = nl < 0 ? '' : chunk.slice(nl + 1);
    chunks.push(`${header}\n${slimSection(header, body)}`);
  }
  return chunks.join('');
}

function slimSection(header, body) {
  if (header.startsWith('## Project and Git State')) return slimGitBody(body);
  if (header.startsWith('## Dispatches')) return slimDispatchBody(body);
  if (header.startsWith('## Session Marker')) return slimMarkerBody(body);
  if (header.startsWith('## Machine State')) return slimMachineBody(body);
  if (header.startsWith('## Model Handoff Note')) return shrinkNoModelNote(body);
  if (header.startsWith('## Unanswered Fleet Messages')) {
    const count = (body.match(/(?:這 |^)(\d+) 則/m) || [])[1];
    const file = (body.match(/^完整清單：(.+)$/m) || [])[1];
    if (count && file) {
      // statSync first: a FIFO or device would block readFileSync forever with no writer.
      try {
        if (fs.statSync(file).isFile()) { fs.readFileSync(file); return `${count} 則未答，清單：${file}，用 fleet recent --unseen 讀\n\n`; }
      } catch {}
    }
    return body;
  }
  if (header.startsWith('## Fleet State')) return slimFleetBody(body);
  return body;
}

function slimGitBody(body) {
  const lines = String(body).split('\n');
  const branch = lines.find((l) => l.startsWith('branch:')) || 'branch: unavailable';
  const head = lines.find((l) => l.startsWith('HEAD:')) || 'HEAD: unavailable';
  const rawU = lines.find((l) => l.startsWith('uncommitted:'));
  let uncommitted = 'uncommitted: 0';
  if (rawU) {
    const n = /uncommitted:\s*(\d+)/.exec(rawU);
    uncommitted = n ? `uncommitted: ${n[1]}` : (/none/.test(rawU) ? 'uncommitted: 0' : rawU);
  }
  const rawW = lines.find((l) => l.startsWith('worktrees:'));
  const wn = rawW && /worktrees:\s*(\d+)/.exec(rawW);
  const worktrees = wn ? `worktrees: ${wn[1]}` : (rawW ? rawW : 'worktrees: 0');
  return `${branch}\n${head}\n${uncommitted}\n${worktrees}\n`;
}

function slimDispatchBody(body) {
  const lines = String(body).split('\n');
  const count = lines.find((l) => /^(dispatches:|no dispatch|unavailable:)/.test(l)) || '';
  const running = lines.filter((l) => /^\s+- /.test(l) && /\bRUNNING\b/.test(l) && !/re-attach:/.test(l));
  return `${[count, ...running].filter(Boolean).join('\n')}\n`;
}

function slimMarkerBody(body) {
  // An expired code review line ("code review: ... [stale]") is not injected (Fleet-Task 01M9JGGC86QZG68P7YXQS9DZ87):
  // a stale verdict says nothing about the state after compaction; the review family re-derives it on the next round.
  const kept = String(body).split('\n').filter((l) => l.trim() && !/absent \(/.test(l) && !/^code review:.*\[stale\]/.test(l)).slice(0, 4);
  return kept.length ? `${kept.join('\n')}\n` : '';
}

function slimMachineBody(body) {
  const fc = String(body).split('\n').find((l) => /failure counter:/i.test(l));
  return fc ? `${fc}\n` : '';
}

function slimFleetBody(body) {
  const text = String(body);
  const file = (text.match(/^full list \((\d+)\): (.+)$/m) || []);
  const fallback = () => text.split(/^(?=### )/m).map((part) => {
    if (!part.startsWith('### Open fleet tasks')) return part;
    const lines = part.replace(/\s+$/, '').split('\n');
    const pathLine = lines.find((l) => l.startsWith('full list')) || '';
    const tasks = lines.filter((l) => l && l !== lines[0] && l !== pathLine && !l.startsWith('...') && l !== 'none');
    return [lines[0], pathLine, ...tasks.slice(0, 3)].filter(Boolean).join('\n') + '\n';
  }).join('');
  if (!file[2] || !fs.existsSync(file[2])) return fallback();
  const details = `${file[2]}.state`;
  try { fs.writeFileSync(details, text, { mode: 0o600 }); } catch { return fallback(); }
  const total = (text.match(/^在途[：: ]+(\d+)/m) || [])[1];
  const mine = (text.match(/球在我[：: ]+(\d+)/) || [])[1];
  const title = (text.match(/^### [^\n]*\(reserved, never cut[^\n]*/gm) || []).join('\n');
  const warning = text.split(/^### /m)[0].split(/\r?\n/).filter((l) => l.startsWith('!! ') && FLEET_BUFFER_FAIL_RE.test(l)).join('\n');
  // Unreadable numbers: no 在途 line at all (the 2400 B injection fix — the old 未知 fallback printed
  // "在途 未知，球在我 未知" whenever the checkpoint text carried no readable count).
  const counts = total !== undefined && mine !== undefined ? `在途 ${total}，球在我 ${mine}，` : '';
  return `${warning ? warning + '\n' : ''}${title}\n${counts}清單：${file[2]}，狀態：${details}\n\n`;
}

// --- assemble -------------------------------------------------------------------------------

/**
 * buildHandoff({sessionId, cwd, now?, dirs?, gitRunner?, statusScript?, snapshot, machineState, tail})
 *   snapshot: {snapshot}|{error} from the caller's single workflow-snapshot collect()
 *   machineState: ready-made text; tail: {body, header} ready-made transcript-tail text or null
 *   inbound: unanswered fleet messages (hooks/state-checkpoint-lib.js extractUnansweredChannels), reserved section
 * Returns the markdown for the file. Section order is the contract.
 */
function buildHandoff(opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const dirs = opts.dirs || {};
  const sessionId = opts.sessionId || '';
  const budgetMs = Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : HANDOFF_DEADLINE_MS;
  const deadlineAt = Date.now() + budgetMs;
  const safe = (fn) => { try { return fn(); } catch (e) { return unavailable(`error: ${e && e.message}`); } };

  const roots = new Set();
  const by = opts.snapshot && opts.snapshot.snapshot && opts.snapshot.snapshot.marker;
  if (by && by.root_run_id) roots.add(by.root_run_id);
  if (by && Array.isArray(by.campaign_roots)) for (const x of by.campaign_roots) roots.add(x);

  const raw = {
    git: safe(() => gitSection(opts.cwd, opts.gitRunner, deadlineAt)),
    dispatch: safe(() => dispatchSection({ sessionId, roots, now, dirs, statusScript: opts.statusScript, deadlineAt })),
    marker: safe(() => markerLedgerSection(opts.snapshot)),
  };
  const titles = { git: 'Project and Git State', dispatch: 'Dispatches', marker: 'Session Marker and Decision Ledger' };
  const caps = { git: SECTION_CAPS.git, dispatch: SECTION_CAPS.dispatch, marker: SECTION_CAPS.marker };
  const render = (k) => capLines(raw[k], caps[k]);
  const modelTitle = 'Model Handoff Note (reserved, never cut)';
  const machine = opts.machineState ? `${opts.machineState.replace(/\s+$/, '')}\n\n` : '';
  const inboundText = inboundSection(opts.inbound, INBOUND_BUDGET, inboundListWriter(sessionId, dirs));
  const pmSeat = safe(() => isPmSeat(deadlineAt, sessionId)) === true;
  const tableReserve = pmSeat ? Buffer.byteLength(`## ${TABLE_TITLE}\n`) + TABLE_CAP + 2 : 0; // known before the note is read
  const fleetRaw = safe(() => collectFleetState({ cwd: opts.cwd, sessionId, dirs, deadlineAt }));
  let fleetScale = 1;
  let fleetText = typeof fleetRaw === 'string' ? fleetRaw : renderFleetState(fleetRaw, fleetScale);
  const openOriginal = (fleetRaw && typeof fleetRaw === 'object' && fleetRaw.openPart && typeof fleetRaw.openPart.body === 'string')
    ? fleetRaw.openPart.body : null;
  const listFull = (typeof fleetText === 'string' && fleetText.includes('## Fleet State')) ? followupListAddon(deadlineAt) : '';
  const fitFleetReserved = (cap) => {
    if (typeof fleetText !== 'string' || !fleetRaw || typeof fleetRaw !== 'object') return;
    if (openOriginal != null && fleetRaw.openPart) fleetRaw.openPart.body = openOriginal;
    const listMin = listFull ? Math.min(Buffer.byteLength(listFull), Buffer.byteLength('### 未結清單\n其餘 99 列：node scripts/followup-list.js\n')) : 0;
    const renderedNow = () => renderFleetState(fleetRaw, fleetScale);
    if (Buffer.byteLength(inboundText) + Buffer.byteLength(renderedNow()) + listMin > cap) {
      const allowance = cap - Buffer.byteLength(inboundText) - listMin;
      const p = fleetRaw.openPart;
      if (p && p.rendered && openOriginal != null) {
        const [pointer, ...bodyLines] = openOriginal.split('\n');
        p.body = pointer;
        const baseBytes = Buffer.byteLength(renderedNow());
        const picked = selectOpenTaskLines(bodyLines, Math.max(0, allowance - baseBytes - 48));
        p.body = [pointer, ...picked.keep, ...(picked.omitted ? [`... ${picked.omitted} more`] : [])].join('\n');
      }
    }
    fleetText = safe(() => renderFleetState(fleetRaw, fleetScale));
    if (!listFull || typeof fleetText !== 'string' || !fleetText.includes('## Fleet State')) return;
    const base = fleetText.endsWith('\n') ? fleetText : `${fleetText}\n`;
    const room = cap - Buffer.byteLength(inboundText) - Buffer.byteLength(base);
    const clipped = clipFollowup(listFull, Math.max(0, room));
    if (clipped) fleetText = base + clipped;
  };
  fitFleetReserved(followupReservedCap({
    reservedCap: RESERVED_CAP, bodyCap: BODY_CAP, tableReserve, modelRoomMin: MODEL_ROOM_MIN, fixed: 0, floorReserve: 0, scaled: false,
  }));
  const frame = (t) => Buffer.byteLength(`## ${t}\n\n\n`);
  // the "tail omitted" line (~115 bytes) is reserved too, so a full body never overshoots BODY_CAP
  const fixed = (opts.tail ? 120 : 0) + Buffer.byteLength(machine) + frame(modelTitle) + frame(titles.git) + frame(titles.dispatch) + frame(titles.marker);
  // What the model section may take at most: git / dispatch / marker keep SECTION_FLOOR each, so the body can never pass
  // BODY_CAP. When that leaves the note under MODEL_ROOM_MIN, the fleet block is rebuilt with smaller caps first.
  // Reserve each floor only up to the bytes that section actually wrote. A shortened section must not
  // hold phantom floor bytes while a full model note still has text left, or the tail looks like spare room.
  const floorReserve = () => Object.keys(titles).reduce((n, k) => n + Math.min(SECTION_FLOOR, Buffer.byteLength(render(k))), 0);
  const modelRoom = () => BODY_CAP - tableReserve - Buffer.byteLength(inboundText) - Buffer.byteLength(fleetText) - fixed - floorReserve();
  if (fleetText && modelRoom() < MODEL_ROOM_MIN && fleetRaw && typeof fleetRaw === 'object') {
    fleetScale = Math.max(0.25, 1 - (MODEL_ROOM_MIN - modelRoom()) / Math.max(1, Buffer.byteLength(fleetText)));
    fitFleetReserved(followupReservedCap({
      reservedCap: RESERVED_CAP,
      bodyCap: BODY_CAP,
      tableReserve,
      modelRoomMin: MODEL_ROOM_MIN,
      fixed,
      floorReserve: floorReserve(),
      scaled: true,
    }));
  }
  const bodyCap = BODY_CAP - tableReserve - Buffer.byteLength(inboundText) - Buffer.byteLength(fleetText); // reserved sections come off the top
  const othersLen = () => Object.keys(titles).reduce((n, k) => n + Buffer.byteLength(render(k)), 0);
  // The model section's budget: at least MODEL_MIN when the budget allows, more when the other sections leave room; never
  // more than the budget leaves after the three others' floors. It depends only on the sizes of the other sections, so
  // the note is read (and settled) exactly once.
  const modelCap = Math.max(0, Math.min(bodyCap - fixed - floorReserve(), Math.max(SECTION_CAPS.model, bodyCap - fixed - othersLen())));
  const noteSink = {};
  const model = safe(() => modelNoteSection({ sessionId, now, dirs, cap: modelCap, deadlineAt, sink: noteSink }));
  const tableText = noteSink.store ? '' : safe(() => handoffTableSection(noteSink.text, pmSeat)); // the store model section has no 接續表 block
  // Shrink git / dispatch / marker only as far as the model section needs, the shortfall shared in proportion to how
  // much each has above SECTION_FLOOR (so no single section is cut to its floor while another stays full).
  const deficit = fixed + othersLen() + Buffer.byteLength(model) - bodyCap;
  if (deficit > 0) {
    const have = {};
    let slack = 0;
    for (const k of Object.keys(titles)) { have[k] = Math.min(caps[k], Buffer.byteLength(render(k))); slack += Math.max(0, have[k] - SECTION_FLOOR); }
    for (const k of Object.keys(titles)) {
      const give = slack > 0 ? Math.ceil(deficit * Math.max(0, have[k] - SECTION_FLOOR) / slack) : 0;
      caps[k] = Math.max(SECTION_FLOOR, have[k] - give);
    }
  }
  const omitKeys = new Set();
  let finalModel = model;
  let omitModel = false;
  let finalMachine = machine;
  const optBytes = () => {
    let n = (opts.tail ? 120 : 0) + Buffer.byteLength(finalMachine);
    for (const k of Object.keys(titles)) {
      if (!omitKeys.has(k)) n += Buffer.byteLength(`## ${titles[k]}\n${render(k)}\n\n`);
    }
    if (!omitModel) n += Buffer.byteLength(`## ${modelTitle}\n${finalModel}\n\n`);
    return n;
  };
  if (optBytes() > bodyCap) {
    // Reserved sections leave less room than SECTION_FLOOR * 3: shrink optional sections below floor or omit them.
    const have = {};
    let slack = 0;
    const overFloor = optBytes() - bodyCap;
    for (const k of Object.keys(titles)) {
      have[k] = Math.min(caps[k], Buffer.byteLength(render(k)));
      slack += Math.max(0, have[k] - 60);
    }
    for (const k of Object.keys(titles)) {
      const give = slack > 0 ? Math.ceil(overFloor * Math.max(0, have[k] - 60) / slack) : 0;
      caps[k] = Math.max(60, have[k] - give);
    }
    for (const k of ['dispatch', 'marker', 'git']) {
      if (optBytes() <= bodyCap) break;
      omitKeys.add(k);
    }
    if (optBytes() > bodyCap) {
      const mRoom = bodyCap - (optBytes() - Buffer.byteLength(`## ${modelTitle}\n${finalModel}\n\n`));
      const mOverhead = frame(modelTitle) + 10;
      if (mRoom >= mOverhead + 30) {
        const keep = mRoom - mOverhead;
        finalModel = `${Buffer.from(finalModel).subarray(0, keep).toString('utf8').replace(/\uFFFD+$/, '')}\n[...cut]`;
      } else {
        omitModel = true;
      }
    }
    if (optBytes() > bodyCap) finalMachine = '';
  }
  let out = '';
  for (const k of Object.keys(titles)) {
    if (!omitKeys.has(k)) out += `## ${titles[k]}\n${render(k)}\n\n`;
  }
  if (!omitModel) out += `## ${modelTitle}\n${finalModel}\n\n`;
  out += finalMachine;
  out += tableText;
  out += inboundText;
  out += fleetText;
  const used = Buffer.byteLength(out);
  const room = BODY_CAP - used; // used already holds the reserved sections
  if (opts.tail) {
    // The tail is the auxiliary section: it takes only what the sections above leave (room), never a hard
    // ceiling of its own. SessionStart(compact) drops this section from the injection entirely
    // (hooks/session-start.js slimCheckpoint, S10), so the on-disk checkpoint keeps the newest turn whole
    // (state-checkpoint-newest-verbatim / R10-E) while the model never sees the tail.
    if (room >= TAIL_MIN_BYTES) {
      const tail = `${opts.tail.header}${opts.tail.body}`;
      out += Buffer.byteLength(tail) <= room
        ? tail
        : `${Buffer.from(tail).subarray(0, room - 60).toString('utf8').replace(/�+$/, '')}\n[...transcript tail cut to fit the handoff cap]\n`;
    } else if (room >= 98) {
      out += '## Transcript Tail (auxiliary reference)\nomitted: the sections above used the handoff size cap\n';
    }
  }
  return out;
}

// --- budget warning -------------------------------------------------------------------------

// The full context_budget cfg (t2, gap, mode, t2Ratio, per_model, ...) from the same parse the context-budget
// judgment uses (config-path.js readContextBudget, incl. per_model): a second reader here would drift (it once
// ignored context_budget.mode=off and the per_model supersession).
function readBudget(opts = {}) {
  const { readContextBudget, applyPerModel } = require('./config-path.js');
  // BL-0205: per_model tiers by the first known model id that matches a pattern (opts.models, in priority order, then opts.model).
  const ids = [...(Array.isArray(opts.models) ? opts.models : []), opts.model].filter((m) => typeof m === 'string' && m);
  let c = readContextBudget({ env: opts.env, home: opts.home });
  for (const m of ids) {
    const next = applyPerModel(c, m);
    if (next !== c) { c = next; break; }
  }
  return c;
}

// The model context window the context-budget judgment would use for this session, from the same sources in
// the same order: the window remembered in the context-budget state file, the statusline live file (any age —
// a session's window never changes, so a stale file still carries the right window), then the explicit
// overrides (env AUTOPILOT_CONTEXT_WINDOW, then config context_budget.window). Null = unknown window, where
// the judgment keeps the configured t2 (scaleTiers never scales up), so stating cfg.t2 is not a guess.
function modelWindowOf(opts, env, rawContextBudget) {
  let window = null;
  if (typeof opts.sessionId === 'string' && opts.sessionId) {
    try {
      const { sanitizeSessionId, resolveLiveDir, readLive } = require('./live-state-dir.js');
      const sid = sanitizeSessionId(opts.sessionId);
      const base = resolveLiveDir({ env }).base;
      // The same state file the judgment reads (hooks/context-budget.js: stateDirOf + <sid>.json).
      const stDir = env.AUTOPILOT_CONTEXT_BUDGET_DIR || path.join(base, 'context-budget');
      try {
        const st = JSON.parse(fs.readFileSync(path.join(stDir, `${sid}.json`), 'utf8'));
        if (st && typeof st === 'object' && Number.isFinite(st.knownWindow) && st.knownWindow > 0) window = st.knownWindow;
      } catch { /* no state file yet */ }
      if (window === null) {
        const rec = readLive(base, sid, { kind: 'main', maxAgeMs: Number.MAX_SAFE_INTEGER });
        // A file this session's context-budget hook wrote itself is a derived echo, not the statusline window.
        if (rec && rec.writer !== 'context-budget' && rec.context_window
          && Number.isFinite(rec.context_window.context_window_size) && rec.context_window.context_window_size > 0) {
          window = rec.context_window.context_window_size;
        }
      }
    } catch { /* unreadable live dir: fall through to the overrides */ }
  }
  if (window === null) {
    const { normWindowOverride } = require('./config-path.js');
    window = normWindowOverride(env.AUTOPILOT_CONTEXT_WINDOW)
      || (rawContextBudget && typeof rawContextBudget === 'object' ? normWindowOverride(rawContextBudget.window) : null)
      || null;
  }
  return window;
}

/**
 * budgetWarning({projectDir?, model?, models?, sessionId?, env?, home?, resolve?}) -> string|null
 * null when the budget hint is off (context_budget.mode / env), the auto-compact window cannot be resolved,
 * or the effective T2 + gap fits under the compaction point. The stated T2 is the EFFECTIVE tier the
 * context-budget judgment fires at (hooks/context-budget-lib.js tiersForKnownWindow / scaleTiers with the
 * same cfg, window and autoCompactWindow), never the raw configured t2. When that value cannot be read at
 * all the line says 讀不到 instead of stating a guessed number.
 */
function budgetWarning(opts = {}) {
  const env = opts.env || process.env;
  let cfg, raw;
  try {
    const { readContextBudget, applyPerModel } = require('./config-path.js');
    const parsed = {};
    cfg = readContextBudget({ env, home: opts.home, parsedOut: parsed });
    // BL-0205: per_model tiers by the first known model id that matches a pattern (opts.models, in priority order, then opts.model).
    const ids = [...(Array.isArray(opts.models) ? opts.models : []), opts.model].filter((m) => typeof m === 'string' && m);
    for (const m of ids) {
      const next = applyPerModel(cfg, m);
      if (next !== cfg) { cfg = next; break; }
    }
    raw = parsed.contextBudget;
  } catch {
    // The cfg the judgment reads cannot be read: the effective T2 is not stated rather than guessed.
    return 'Context budget config 讀不到 (unreadable): the effective T2 cannot be stated rather than guessed, so no T2 number is given. Nothing was changed.';
  }
  if (cfg.mode === 'off') return null;
  let win;
  try {
    const resolve = opts.resolve || require('./autocompact-window.js').resolve;
    win = resolve({ projectDir: opts.projectDir, model: opts.model, env, home: opts.home });
  } catch { return null; }
  const acw = win && Number.isFinite(win.configured) && win.configured > 0 ? win.configured : null;
  if (acw === null || win.enabled === false) return null;
  let lib;
  try { lib = require('../../hooks/context-budget-lib.js'); } catch {
    return 'Context budget config: the effective T2 讀不到 (the context-budget tier function is unavailable), so no T2 number is stated. Nothing was changed.';
  }
  const k = (n) => `${Math.round(n / 1000)}k`;
  try {
    const window = modelWindowOf(opts, env, raw);
    const gap = Number.isFinite(cfg.gap) ? cfg.gap : DEFAULT_GAP_TOKENS;
    // The effective T2 is the same value the context-budget judgment fires at:
    //   - known window: tiersForKnownWindow (the formula, capped under the compaction point);
    //   - unknown window with a fixed override (env AUTOPILOT_CONTEXT_BUDGET_T2, or a per_model t2 the
    //     operator set for this model): the override does not move with the window, so it IS the effective
    //     T2 (scaleTiers never changes it);
    //   - unknown window, no fixed override: the configured/default t2 is window-dependent (the formula
    //     supersedes it once the window is known), so it cannot be stated — it is used only for the fit-check.
    const fixedOverride = Boolean(cfg.envT2) || Boolean(cfg.perModelMatch);
    const windowDependent = window === null && !fixedOverride;
    const t2 = window !== null
      ? lib.tiersForKnownWindow(cfg, window, null, acw).t2
      : lib.scaleTiers(cfg, lib.inferWindowTokens(0)).t2;
    const point = window !== null ? Math.min(acw, window) : acw;
    const compactAt = point - AUTOCOMPACT_BUFFER_TOKENS;
    if (t2 + gap <= compactAt) return null; // T2 + gap fits under the compaction point: no warning
    if (windowDependent) {
      // The effective T2 is only knowable from the window the formula divides by; without it the configured
      // value is a guess, so state 讀不到 rather than a number (never the configured t2).
      return 'Context budget config: the model window is unknown (fresh startup, no statusline yet), so the effective T2 is window-dependent and 讀不到 (it changes with the window the formula uses); no T2 number is stated. Nothing was changed.';
    }
    const suggested = t2 + gap + AUTOCOMPACT_BUFFER_TOKENS;
    const pointSrc = window !== null && window < acw ? `model window ${k(window)}` : 'window';
    // The line fires when t2 + gap is past the compaction point. Two distinct failures: t2 itself at or past
    // the point (T2 genuinely never reached) vs t2 under it but t2 + gap over it (T2 is reached, the gap after
    // it is insufficient — do not call that "never reached").
    const failure = t2 >= compactAt
      ? 'so T2 is never reached before Claude Code compacts'
      : 'so the gap after T2 is insufficient (間距不足) before Claude Code compacts (T2 is reached, but there is no room left for the handoff)';
    // The "no handoff reminder comes first" conclusion is only true when T2 itself never arrives: in the
    // insufficient-gap branch T2 IS reached (the reminder fires), so that sentence would contradict the
    // "T2 is reached" statement above it — append it only in the never-reached branch.
    const conclusion = t2 >= compactAt
      ? ' (with auto-compact set T2 is only a handoff reminder, so this only means no handoff reminder comes first)'
      : '';
    // The suggested window is only actionable up to the model's own window: above it no auto-compact window can
    // be set, so do not propose an unreachable number — state the ceiling instead.
    const fits = window !== null && suggested > window
      ? `The model's ${k(window)} window is the ceiling (an auto-compact window cannot exceed it), so the required ${k(gap)} gap after T2 cannot be met at any window; lower the gap or T2 instead. Nothing was changed.`
      : `Window that fits: ${suggested} (t2 + gap + ${AUTOCOMPACT_BUFFER_TOKENS}); takes effect on a later startup. Nothing was changed.`;
    return `Context budget config: auto-compact window ${k(acw)} puts the compaction point at ${k(compactAt)} (${pointSrc} - ${k(AUTOCOMPACT_BUFFER_TOKENS)} buffer), `
      + `but the effective T2 ${k(t2)} + gap ${k(gap)} = ${k(t2 + gap)} is above it, ${failure}${conclusion}. `
      + fits;
  } catch {
    // Config parsing or threshold computation threw (e.g. context_budget.window is not a number): state it,
    // never let the whole block go silent (the caller drops a thrown value to an empty line).
    return 'Context budget config: the effective T2 讀不到 (the window or the tier could not be computed from the config), so no T2 number is stated. Nothing was changed.';
  }
}

// --- compaction point record ----------------------------------------------------------------

const FRESH_WINDOW_MS = 10 * 60 * 1000;
const DEDUPE_READ_BYTES = 256 * 1024;

function alreadyRecorded(file, sessionId, boundaryTs) {
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, DEDUPE_READ_BYTES);
    const fd = fs.openSync(file, 'r');
    let text;
    try { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, st.size - len); text = b.toString('utf8'); } finally { fs.closeSync(fd); }
    for (const line of text.split('\n')) {
      if (!line.includes(boundaryTs)) continue;
      try { const o = JSON.parse(line); if (o.session_id === (sessionId || null) && o.boundary_timestamp === boundaryTs) return true; } catch { /* partial line */ }
    }
  } catch { /* no file yet */ }
  return false;
}

function lastCompactBoundary(transcriptPath) {
  const st = fs.statSync(transcriptPath);
  const len = Math.min(st.size, TRANSCRIPT_SCAN_BYTES);
  const fd = fs.openSync(transcriptPath, 'r');
  let text;
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    text = buf.toString('utf8');
  } finally { fs.closeSync(fd); }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('compact_boundary')) continue;
    let o; try { o = JSON.parse(lines[i]); } catch { continue; }
    if (o && o.type === 'system' && o.subtype === 'compact_boundary') return o;
  }
  return null;
}

function compactionPointsFile(opts = {}) {
  const env = opts.env || process.env;
  if (env.AUTOPILOT_COMPACTION_POINTS_FILE) return env.AUTOPILOT_COMPACTION_POINTS_FILE;
  return path.join(opts.home || os.homedir(), '.autopilot', 'calibration', 'compaction-points.jsonl');
}

/**
 * recordCompactionPoint({sessionId, transcriptPath, projectDir?, model?, env?, home?, now?, resolve?})
 * Appends one row; returns the row, or {skipped: reason}. Never throws.
 * pre_tokens is null (with a reason) when the transcript has no compact_boundary yet.
 */
function recordCompactionPoint(opts = {}) {
  try {
    let boundary = null;
    let reason = null;
    if (!opts.transcriptPath) reason = 'no transcript_path in the payload';
    else {
      try { boundary = lastCompactBoundary(opts.transcriptPath); if (!boundary) reason = 'no compact_boundary in the transcript tail'; } catch (e) { reason = `transcript unreadable: ${e && e.code}`; }
    }
    let win = null;
    try { win = (opts.resolve || require('./autocompact-window.js').resolve)({ projectDir: opts.projectDir, model: opts.model, env: opts.env, home: opts.home }); } catch { win = null; }
    const meta = boundary && boundary.compactMetadata;
    let pre = meta && Number.isFinite(meta.preTokens) ? meta.preTokens : null;
    const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
    const bts = boundary && boundary.timestamp ? String(boundary.timestamp) : null;
    // Freshness: a boundary older than this compaction's PreCompact checkpoint (or, with no checkpoint time,
    // older than a fixed window) belongs to an earlier compaction: record no number rather than a wrong one.
    if (boundary && pre !== null) {
      const t = Date.parse(bts);
      const floor = Number.isFinite(opts.notBeforeMs) ? opts.notBeforeMs : nowMs - FRESH_WINDOW_MS;
      if (!Number.isFinite(t)) { pre = null; reason = 'compact_boundary has no usable timestamp, so it cannot be tied to this compaction'; }
      else if (t < floor) {
        pre = null;
        reason = `stale compact_boundary (${bts}) is older than this compaction's ${Number.isFinite(opts.notBeforeMs) ? 'PreCompact checkpoint' : '10 minute window'}; its preTokens belong to an earlier compaction`;
      }
    }
    const row = {
      schema: 'autopilot.compaction-point/1',
      at: new Date(Number.isFinite(opts.now) ? opts.now : Date.now()).toISOString(),
      session_id: opts.sessionId || null,
      pre_tokens: pre,
      trigger: meta && meta.trigger ? String(meta.trigger) : null,
      boundary_timestamp: boundary && boundary.timestamp ? String(boundary.timestamp) : null,
      window: win && Number.isFinite(win.configured) ? win.configured : null,
      window_source: win ? win.source : null,
      buffer_assumed: AUTOCOMPACT_BUFFER_TOKENS,
      cc_version: boundary && typeof boundary.version === 'string' ? boundary.version : null,
      note: pre === null ? (reason || 'compact_boundary carries no compactMetadata.preTokens') : null,
    };
    const file = compactionPointsFile(opts);
    if (bts && alreadyRecorded(file, opts.sessionId, bts)) return { skipped: 'this (session, boundary_timestamp) is already recorded' };
    const store = require('./jsonl-store.js');
    store.ensureDir(path.dirname(file));
    store.appendRow(file, row);
    return row;
  } catch (e) {
    return { skipped: `record failed: ${clip(e && e.message, 100)}` };
  }
}

module.exports = {
  resumeListsWork, shrinkNoModelNote,
  buildHandoff, newestLedgerName, fleetStateSection, openTasksPart, openFleetTasksFile, OPEN_TASKS_BUDGET, fleetBinResolved, recordCoverage, coverageRecordFile, COVERAGE_ID_RE, gitSection, dispatchSection, markerLedgerSection, modelNoteSection, modelNotePath, handoffTableSection, slimForInjection, deferFleetToResume, capCompactInjection, INJECT_NOTE_CAP_BYTES,
  selectOpenTaskLines, followupReservedCap, followupTimeoutMs, followupListAddon,
  budgetWarning, readBudget, recordCompactionPoint, lastCompactBoundary, compactionPointsFile,
  AUTOCOMPACT_BUFFER_TOKENS, DEFAULT_GAP_TOKENS, DEFAULT_T2_TOKENS, BODY_CAP, SECTION_CAPS, INBOUND_BUDGET, inboundSection, HANDOFF_DEADLINE_MS,
};
