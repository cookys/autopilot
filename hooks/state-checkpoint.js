#!/usr/bin/env node
/**
 * state-checkpoint — PreCompact hook (Node.js, v2.7.2+)
 *
 * v2.7.1 was bash + asked Claude to Edit-append context (best-effort, often
 * dropped under load). v2.7.2 rewrites this hook to PARSE THE TRANSCRIPT
 * ITSELF and write verbatim turns to compaction-state-<session_id>.md — no Claude
 * compliance dependency.
 *
 * Architecture (per project/plans/_archive/2026/05/2026-05-14-context-handoff-hardening.md):
 * - Filter-first / tail-after / newest-first iteration with byte cap
 * - Per-block thinking truncation (preserves reasoning shape, prevents bloat)
 * - Visible failure diagnostic INTO checkpoint file + stderr emit
 * - Diagnostic log at ~/.autopilot/.state-checkpoint.log (JSONL, rotate 1MB)
 * - Fail-open: exit 0 even on errors (matches log-error / reload-watch convention)
 * - chmod 600 on all output files
 * - Reads only what the transcript gained since the last compaction: ~/.autopilot/compaction-cursor-<session_id>.json
 *   (0600, tmp + rename) keeps the file identity (inode, prefix anchor), the byte offset of the last complete line, the
 *   counts, and the byte locations of the kept turns and unanswered messages, never their text, plus a checksum of all that. A cursor that does not
 *   match (other inode, shorter file, changed prefix, other version, damaged) means a full read, with the same output.
 *   Cursors untouched for 7 days are removed.
 *
 * Output: stdout text injection (command-type hook) — optional supplement
 * note for Claude; the heavy lifting is already done by this hook.
 *
 * Inspired by tanweai/pua session-restore.sh (MIT License) — extended with
 * hook-self-extraction (the original relied on LLM voluntary append).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// === Constants ===
// Pure helpers + invariants extracted to state-checkpoint-lib.js (2026-06-01 v2.7.5 test-suite ship).
// The wrapper here owns all fs/process IO; the lib stays unit-testable.
const lib = require('./state-checkpoint-lib.js');
const {
  truncateUtf8Safe,
  renderContentBlocks,
  extractTurn,
  readTranscript,
  buildTranscriptTail: libBuildTranscriptTail,
  dropToolNoise,
  selectFailureCounter,
  compactionStateName,
  PER_TURN_BUDGET,
  THINKING_BLOCK_CAP,
  MAX_LINE_BYTES,
  FAILURE_COUNTER_STALE_MS,
} = lib;

const STATE_DIR = path.join(os.homedir(), '.autopilot');
const LOG_FILE = path.join(STATE_DIR, '.state-checkpoint.log');
const LOG_ROTATE_BYTES = 1 * 1024 * 1024; // 1 MB
// The tail is the supplement, not the state: the workflow snapshot leads the file (plan
// project/plans/2026-10-13-workflow-snapshot-at-compaction.md). 4 turns / 3 KB of text-bearing turns, and the
// tail now goes LAST, after the repo/dispatch/marker/model-handoff sections (scripts/lib/compaction-handoff.js).
const TRANSCRIPT_TAIL_N = parseInt(process.env.TRANSCRIPT_TAIL_N || '4', 10);
const TRANSCRIPT_BYTE_CAP = parseInt(process.env.TRANSCRIPT_BYTE_CAP || '3072', 10);
const SNAPSHOT_FILE_BYTES = 6000;
const SNAPSHOT_STDOUT_BYTES = 3000;

// === Helpers ===

function readFailureCounter() {
  try {
    const files = fs.readdirSync(STATE_DIR)
      .filter(f => f.startsWith('.failure_count_'))
      .map(f => ({ name: f, mtimeMs: fs.statSync(path.join(STATE_DIR, f)).mtimeMs }));
    const { current, stale } = selectFailureCounter(files, Date.now());
    // Opportunistically unlink orphan counters (>7d) so the scan doesn't grow
    // unbounded (backlog: "Failure counter cleanup — housekeeping").
    for (const name of stale) {
      try { fs.unlinkSync(path.join(STATE_DIR, name)); } catch { /* ignore */ }
    }
    if (!current) return 0;
    const v = fs.readFileSync(path.join(STATE_DIR, current), 'utf8').trim();
    return parseInt(v, 10) || 0;
  } catch {
    return 0;
  }
}

function appendLog(record) {
  try {
    if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    // Rotate if too large
    try {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size > LOG_ROTATE_BYTES) {
        fs.renameSync(LOG_FILE, LOG_FILE + '.1');
      }
    } catch { /* file may not exist yet */ }
    const line = JSON.stringify(record) + '\n';
    // Cap log line ≤ 4000 bytes for POSIX O_APPEND atomicity (PIPE_BUF=4096)
    const capped = line.length > 4000 ? JSON.stringify({ ...record, _note: 'line truncated' }).slice(0, 3999) + '\n' : line;
    fs.appendFileSync(LOG_FILE, capped, { mode: 0o600 });
    try { fs.chmodSync(LOG_FILE, 0o600); } catch { /* ignore */ }
  } catch (err) {
    // Last resort — stderr (always available)
    process.stderr.write(`[state-checkpoint] log write failed: ${err.message}\n`);
  }
}

// Allowed roots are HOME and the few HOME subpaths that may legitimately be symlinks to another
// volume (dot-claude, its projects dir, ~/projects), each compared by realpath and by path boundary.
function isInsideHome(realPath) {
  const home = os.homedir();
  const roots = [home, path.join(home, '.claude'), path.join(home, '.claude', 'projects'), path.join(home, 'projects')];
  for (const r of roots) {
    let real;
    try { real = fs.realpathSync(r); } catch { continue; }
    if (realPath === real || realPath.startsWith(real.endsWith(path.sep) ? real : real + path.sep)) return true;
  }
  return false;
}

// Wrapper-side emitFailure — delegates to lib + writes to process.stderr so the
// diag surfaces in the active session (per QA r2#6).
function emitFailure(reason, lastStep, extraDetail = '') {
  return lib.emitFailure(reason, lastStep, extraDetail, process.stderr);
}

// truncateUtf8Safe / renderContentBlocks / extractTurn now come from the lib
// (imported above). They contain no IO so they are unit-tested directly.

const CURSOR_NAME = /^compaction-cursor-[A-Za-z0-9_-]+\.json(?:\.tmp-[A-Za-z0-9-]+)?$/;

// Best effort: without a saved cursor the next compaction reads the whole transcript again.
function saveCursor(file, cursor) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(cursor), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* never created */ }
  }
  try {
    for (const name of fs.readdirSync(STATE_DIR)) {
      if (!CURSOR_NAME.test(name)) continue;
      const old = path.join(STATE_DIR, name);
      try { if (Date.now() - fs.statSync(old).mtimeMs > FAILURE_COUNTER_STALE_MS) fs.unlinkSync(old); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function parseTranscript(transcriptPath, sessionId) {
  const cursorFile = compactionStateName(sessionId) ? path.join(STATE_DIR, `compaction-cursor-${sessionId}.json`) : null;
  let cursor = null;
  try { if (cursorFile) cursor = JSON.parse(fs.readFileSync(cursorFile, 'utf8')); } catch { /* absent or damaged: full read */ }
  try {
    const { prefixAnchor } = require('./cost-tracker-lib.js');
    const result = readTranscript({ fs, file: transcriptPath, tailN: TRANSCRIPT_TAIL_N || 20, cursor, anchorOf: prefixAnchor });
    if (cursorFile && result.cursor) saveCursor(cursorFile, result.cursor);
    return result.parsed;
  } catch (err) {
    throw new Error(`cannot read transcript: ${err.code || err.message}`);
  }
}

// buildTranscriptTail moved to state-checkpoint-lib.js. Wrapper calls into the
// lib with the env-overridable tail-N + byte-cap so the runtime knobs survive.
function buildTranscriptTail(turns) {
  return libBuildTranscriptTail(dropToolNoise(turns), {
    tailN: TRANSCRIPT_TAIL_N,
    byteCap: TRANSCRIPT_BYTE_CAP,
  });
}

// The workflow snapshot (scripts/lib/workflow-snapshot.js). Every source inside it is fail-open; these
// wrappers cover the require itself, so a missing or broken collector never costs the checkpoint file.
// Collect once (it runs git and reads several files), render once per size: the saved file and the
// PreCompact stdout want different byte budgets of the same snapshot.
function collectWorkflowSnapshot(input) {
  try {
    const { collect } = require('../scripts/lib/workflow-snapshot.js');
    return { snapshot: collect({ sessionId: input.session_id, cwd: input.cwd }) };
  } catch (err) {
    return { error: String(err && err.message).slice(0, 120) };
  }
}

function renderWorkflowSnapshot(collected, maxBytes) {
  if (collected.error !== undefined) return `Workflow state: unavailable (collector failed: ${collected.error})`;
  try {
    const { render } = require('../scripts/lib/workflow-snapshot.js');
    return render(collected.snapshot, { maxBytes });
  } catch (err) {
    return `Workflow state: unavailable (collector failed: ${String(err && err.message).slice(0, 120)})`;
  }
}

// PostCompact (plan §2.6, P4): did the summary keep the branch and the stage the session was on?
// Advisory only: PostCompact has no decision control, and the model still gets the checkpoint file
// from session-start. One advisory row for the owner when the summary lacks either; one log line always.
function postCompactCheck(input) {
  const summary = typeof input.compact_summary === 'string' ? input.compact_summary : '';
  const { facts } = require('../scripts/lib/workflow-snapshot.js');
  const f = facts({ sessionId: input.session_id, cwd: input.cwd });
  const missing = [];
  if (f.branch && !summary.includes(f.branch)) missing.push(`branch ${f.branch}`);
  if (f.stage && !new RegExp(`(^|[^A-Za-z0-9_-])${f.stage.replace(/[^A-Za-z0-9_-]/g, '')}($|[^A-Za-z0-9_-])`, 'i').test(summary)) missing.push(`stage ${f.stage}`);
  appendLog({ ts: new Date().toISOString(), hostname: os.hostname(), session_id: input.session_id || '<unknown>', status: missing.length ? 'postcompact_summary_missing' : 'postcompact_ok', missing, summary_bytes: Buffer.byteLength(summary) });
  if (missing.length && input.session_id) {
    require('./_shared/advisory-sink.js').writeAdvisory({
      sid: input.session_id,
      kind: 'compact-summary-lost-state',
      severity: 'info',
      text: `The compaction summary does not mention the ${missing.join(' or the ')} this session was on. The saved checkpoint is re-injected after compaction, so re-check it before continuing.`,
    });
  }
}

// Arm one post-compact size measurement in the context-budget state file. Measurement itself
// happens on the next context-budget read. This does not change what the checkpoint writes.
// Read-modify-write of the session's context-budget state under the same short lock as context-budget.js.
// No lock => proceed unlocked (advisory, fail open). `mutate(st)` edits the state in place.
function mutateBudgetState(sessionId, mutate) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  const { resolveLiveDir, sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
  const sid = sanitizeSessionId(sessionId);
  const live = resolveLiveDir();
  const stDir = process.env.AUTOPILOT_CONTEXT_BUDGET_DIR || path.join(live.base, 'context-budget');
  fs.mkdirSync(stDir, { recursive: true });
  const file = path.join(stDir, `${sid}.json`);
  let st = { calls: 0, lastT1Context: 0, lastT2Context: 0, lastContext: 0, observedMax: 0 };
  const release = require('./context-budget-lib.js').lockStateFile(file);
  try {
    try {
      const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cur && typeof cur === 'object' && !Array.isArray(cur)) st = cur;
    } catch { /* absent or corrupt: a fresh state still carries the change */ }
    if (!Number.isFinite(st.calls)) st.calls = 0;
    mutate(st);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(st));
    fs.renameSync(tmp, file);
    // The fire sidecar restores landFire when the state file is missing: keep it in step with a reset.
    if (!st.landFire) { try { if (fs.existsSync(`${file}.fires`)) fs.writeFileSync(`${file}.fires`, JSON.stringify({ landFire: {}, lastContext: st.lastContext })); } catch { /* best effort */ } }
  } finally { if (release) release(); }
}

function armPostCompactSizeCheck(sessionId) {
  mutateBudgetState(sessionId, (st) => {
    st.postCompactGen = (Number.isFinite(st.postCompactGen) ? st.postCompactGen : 0) + 1;
    st.postCompactArmedAt = Date.now();
    // The compaction ends the cycle: ask for a handoff again on the next climb to a tier.
    require('./context-budget-lib.js').resetPromptCycle(st);
  });
}

// PreCompact: the cycle that ends here is over (reset the prompt counters even when PostCompact never arrives), and an
// AUTO compaction records the context size it happened at, so the tiers can sit below the compaction point the
// session really has. A manual /compact (or an unknown trigger) says nothing about that point and records nothing.
function updateCompactCycleState(input) {
  const lib = require('./context-budget-lib.js');
  const auto = compactTriggerOf(input) === 'auto';
  const observed = auto && typeof input.transcript_path === 'string' && input.transcript_path ? lib.readContextTokens(input.transcript_path) : null;
  mutateBudgetState(input.session_id, (st) => {
    lib.resetPromptCycle(st);
    // Below the floor is a misread: keep the last good value instead of overwriting it.
    if (auto && Number.isFinite(observed) && observed >= lib.OBSERVED_COMPACT_FLOOR) { st.observedCompactAt = observed; st.observedCompactAtTs = new Date().toISOString(); }
  });
}

// Seat sessions: write a fresh machine section to the seat store before anything reads it, so the
// post-compact injection is current (plan 2026-12-01-seat-handoff-files item 5). The model section is
// carried by handoff-write, never written here. Fail-open.
// Seat resolution fallback (Fleet-Task 01MA7D5RH9MZN9HA8NSZ238XRC): resolveSeatResult answers from
// FLEET_SEAT / FLEET_MEMBER before the whoami, and when nothing resolves (e.g. whoami answers
// session_unknown, exit 2) the write is NOT dropped silently: it goes to an identifiable fallback seat
// dir (`unknown-seat` — never a member name that could masquerade as a real seat) and one stderr line
// carries the reason. A resolved seat that came from an env fallback names its source on stderr too.
const FALLBACK_SEAT = 'unknown-seat';
// PreCompact fleet recent snapshot (fleet-views-resume 1A-2). Fail-open: a fleet miss never blocks compaction
// and never writes a partial snapshot. The file sits beside compaction-state and is TTL-swept by session-start.
const RECENT_FILL_TIMEOUT_MS = 3000;
// Named keys only: seat resolution and `fleet whoami` / `bin()` never receive the whole process.env.
function fleetHookEnv() {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    FLEET_BIN: process.env.FLEET_BIN,
    AUTOPILOT_FLEET_BIN: process.env.AUTOPILOT_FLEET_BIN,
    FLEET_ADDRESS: process.env.FLEET_ADDRESS,
    AUTOPILOT_FLEET_ADDRESS: process.env.AUTOPILOT_FLEET_ADDRESS,
    FLEET_SEAT: process.env.FLEET_SEAT,
    FLEET_MEMBER: process.env.FLEET_MEMBER,
    CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
    AUTOPILOT_IDENTITY_CACHE: process.env.AUTOPILOT_IDENTITY_CACHE,
    AUTOPILOT_LIVE_DIR: process.env.AUTOPILOT_LIVE_DIR,
    AUTOPILOT_STATE_DIR: process.env.AUTOPILOT_STATE_DIR,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  };
  // Courier socket is often off the default path; whoami needs this in the child env when set.
  if (process.env.FLEET_COURIER_SOCKET) env.FLEET_COURIER_SOCKET = process.env.FLEET_COURIER_SOCKET;
  return env;
}
function recentFillSnapshotName(sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null;
  return `recent-fill-${sessionId}.json`;
}
function saveRecentFillSnapshot(input) {
  const name = recentFillSnapshotName(input && input.session_id);
  if (!name) return;
  const file = path.join(STATE_DIR, name);
  try {
    const env = fleetHookEnv();
    const res = require('./lib/pm-resume.js').resolveSeatResult(input, env);
    if (!res.ok || !res.seat || !res.seat.member) {
      process.stderr.write(`[state-checkpoint] recent-fill snapshot skipped: ${res.reason || 'no seat member'}\n`);
      return;
    }
    const member = res.seat.member;
    const bin = require('../scripts/lib/fleet-task.js').bin(env);
    const started = Date.now();
    const remain = Math.max(1, RECENT_FILL_TIMEOUT_MS - (Date.now() - started));
    const r = require('child_process').spawnSync(bin, ['recent', '--member', member, '--json'], {
      encoding: 'utf8', timeout: remain, maxBuffer: 4 * 1024 * 1024,
    });
    if (r.error || r.status !== 0) {
      const why = (r.error && (r.error.code || r.error.message)) || `exit ${r.status}`;
      process.stderr.write(`[state-checkpoint] recent-fill snapshot skipped: fleet recent failed (${why})\n`);
      return;
    }
    let page;
    try { page = JSON.parse(r.stdout); } catch {
      process.stderr.write(`[state-checkpoint] recent-fill snapshot skipped: fleet recent returned non-JSON\n`);
      return;
    }
    if (!page || typeof page !== 'object' || !Array.isArray(page.messages)) {
      process.stderr.write(`[state-checkpoint] recent-fill snapshot skipped: fleet recent page missing messages\n`);
      return;
    }
    if (!page.member) page.member = member;
    require('../scripts/lib/recent-fill.js').saveSnapshot({ page, path: file });
  } catch (err) {
    process.stderr.write(`[state-checkpoint] recent-fill snapshot skipped: ${String(err && err.message || err).slice(0, 160)}\n`);
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch { /* ignore */ }
  }
}

// What PreCompact reports as `trigger`: auto (the context filled) or manual (/compact). Anything else is unknown.
function compactTriggerOf(input) {
  const t = input && typeof input.trigger === 'string' ? input.trigger.trim().toLowerCase() : '';
  return t === 'auto' || t === 'manual' ? t : 'unknown';
}

// Local-engine compaction instruction (Fleet-Task 01MB7NKCTNZN7T3Q8DSC1YJ1GW). The hooks docs
// (code.claude.com/docs/en/hooks): a PreCompact hook's PLAIN-TEXT stdout on an "auto" matcher is
// merged into the compaction instructions; JSON output is not. Local seats (the routing-table.json
// implementer_engines rows with local: true, matched by row name / key / alias — the same set
// hooks/subagent-budget.js builds) do not converge on long auto-compactions; a capped, focused
// summary does. The note is emitted ONLY for an auto trigger whose last assistant message is a
// resolvable local model, as the LAST stdout section; cloud and unresolvable seats keep
// byte-identical stdout. Every miss and every error is "no instruction", and nothing here can
// touch the checkpoint write.
const LOCAL_COMPACT_INSTRUCTION =
  '\nLocal engine in this session: keep the compaction summary at most 3000 words. ' +
  'Keep only the in-flight ticket numbers, the next step for each ticket, and decisions not yet written into their tickets.\n';

// The model field of the LAST assistant record in the transcript, or null when there is none or it
// is missing. The model sits at the tail, so read a tail window and scan it BACKWARD, stopping at the
// first assistant record met (the newest one): the same answer as a full forward pass, but the common
// case reads one window instead of the whole transcript (which can run to tens of MB and grows every
// session). The window starts at 1 MiB and grows x4 until a record is found or byte 0 is reached (then
// "no assistant record", exactly what a full pass reports). Line splitting is by the newline BYTE, which
// cannot occur inside a multi-byte UTF-8 sequence; a window that does not start at byte 0 drops its
// first (partial) line. A last assistant record without a model is "unresolvable" (no instruction), not
// a reason to walk further back.
const LAST_ASSISTANT_WINDOW_BYTES = 1024 * 1024; // 1 MiB start window; grows x4 up to the file size
function lastAssistantModel(transcriptPath) {
  try {
    if (typeof transcriptPath !== 'string' || !transcriptPath || !fs.existsSync(transcriptPath)) return null;
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      // null = not an assistant record (keep scanning back); '' = an assistant record without a model.
      const assistantModelOf = (line) => {
        const t = line.trim();
        if (!t) return null;
        let rec;
        try { rec = JSON.parse(t); } catch { return null; }
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
        const msg = rec.message;
        if (!msg || typeof msg !== 'object') return null;
        if (rec.type !== 'assistant' && msg.role !== 'assistant') return null;
        return typeof msg.model === 'string' && msg.model.trim() ? msg.model.trim() : '';
      };
      let window = Math.min(size, LAST_ASSISTANT_WINDOW_BYTES);
      for (;;) {
        const start = size > window ? size - window : 0;
        const len = size - start;
        const buf = Buffer.allocUnsafe(len);
        let got = 0;
        while (got < len) {
          const n = fs.readSync(fd, buf, got, len - got, start + got);
          if (n === 0) break;
          got += n;
        }
        const lines = buf.toString('utf8', 0, got).split('\n');
        // Scan newest-first; when the window does not start at byte 0 its first line is partial: drop it.
        for (let i = lines.length - 1; i >= (start > 0 ? 1 : 0); i -= 1) {
          const model = assistantModelOf(lines[i]);
          if (model !== null) return model || null;
        }
        if (start === 0) return null; // whole file covered: no assistant record
        window = Math.min(size, window * 4);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

// LOCAL_COMPACT_INSTRUCTION when the note must be printed, '' otherwise (see above).
function localCompactInstruction(input, transcriptPath) {
  try {
    if (compactTriggerOf(input) !== 'auto') return '';
    const model = lastAssistantModel(transcriptPath);
    if (!model) return '';
    let engines;
    try {
      engines = require('../scripts/lib/routing-table.js').load().implementer_engines;
    } catch { return ''; } // unreadable table: cloud behavior
    if (!engines || typeof engines !== 'object' || Array.isArray(engines)) return '';
    for (const [rowName, row] of Object.entries(engines)) {
      if (!row || row.local !== true) continue;
      const names = [rowName, row.key, ...(Array.isArray(row.aliases) ? row.aliases : [])]
        .filter((x) => typeof x === 'string' && x.trim())
        .map((x) => x.trim());
      if (names.includes(model)) return LOCAL_COMPACT_INSTRUCTION;
    }
    return '';
  } catch {
    return '';
  }
}

// One log line per PreCompact seat handoff, reason codes only (never transcript or operator text), so a
// compaction that left no handoff file can be told apart from one that did.
function logSeatHandoff(input, seat, result, codes) {
  try {
    appendLog({ ts: new Date().toISOString(), hostname: os.hostname(), session_id: input.session_id || '<unknown>', status: 'seat_handoff', result, codes, seat: seat || null, compact_trigger: compactTriggerOf(input) });
  } catch { /* logging never blocks compaction */ }
}

function writeSeatHandoff(input) {
  const spawnHandoff = (seat, role) => {
    const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '../scripts/handoff-write.js'),
      '--seat', seat, '--role', role, '--trigger', 'precompact', '--compact-trigger', compactTriggerOf(input),
      '--session-id', input.session_id || '', '--transcript-path', input.transcript_path || '', '--cwd', input.cwd || process.cwd()], { encoding: 'utf8', timeout: 20000 });
    if (r.status !== 0) {
      const m = /^reason_code=([a-z_]+)$/m.exec(String(r.stderr || ''));
      const code = (r.error && r.error.code === 'ETIMEDOUT') ? 'timeout' : m ? m[1] : r.error ? String(r.error.code || 'spawn_error').toLowerCase() : `exit_${r.status}`;
      logSeatHandoff(input, seat, 'failed', [code]);
      process.stderr.write(`[state-checkpoint] seat handoff not written: ${code}\n`);
      return;
    }
    let codes = [];
    try { const j = JSON.parse(String(r.stdout || '').trim().split('\n').pop()); if (Array.isArray(j.missing)) codes = j.missing; } catch { /* stdout shape is advisory */ }
    logSeatHandoff(input, seat, codes.length ? 'degraded' : 'ok', codes);
  };
  try {
    const res = require('./lib/pm-resume.js').resolveSeatResult(input, fleetHookEnv());
    if (!res.ok) {
      if (input.agent_id) return null;
      spawnHandoff(FALLBACK_SEAT, 'worker');
      process.stderr.write(`[state-checkpoint] seat handoff written to fallback seat "${FALLBACK_SEAT}": ${res.reason}\n`);
      return null;
    }
    if (input.agent_id) return null;
    spawnHandoff(res.seat.member, res.seat.role === 'pm' ? 'pm' : 'worker');
    if (res.reason) process.stderr.write(`[state-checkpoint] seat handoff for "${res.seat.member}" resolved from ${res.reason} (whoami unavailable)\n`);
    return res.seat.member;
  } catch (err) {
    process.stderr.write(`[state-checkpoint] seat handoff not written: ${err.message}\n`);
    return null;
  }
}

// === Main ===

(function main() {
  const timestamp = new Date().toISOString();
  let sessionId = '<unknown>';
  let transcriptPath = '';
  let status = 'unknown';
  let failureReason = null;
  let kept = 0, total = 0, filteredOut = 0, oversizeSkipped = 0, bytesUsed = 0;

  // Always log start
  try {
    // Read fd 0, not the '/dev/stdin' PATH: Claude Code hands hooks a socket,
    // and opening /dev/stdin on a socket throws ENXIO. The 2026-05-14 reading
    // ("/compact pipes no payload") was this bug; it skipped every real
    // auto-compact too (live CC 2.1.296, 2026-10-12; #6305, context-budget.js).
    // ENXIO/EAGAIN can still mean no usable stdin: skip without a checkpoint.
    let stdin = '';
    try {
      stdin = fs.readFileSync(0, 'utf8');
    } catch (err) {
      if (err.code === 'ENXIO' || err.code === 'EAGAIN') {
        // No payload available: nothing useful to capture without
        // transcript_path, so log a skip and exit cleanly.
        process.stderr.write(`[state-checkpoint] no stdin payload — skipping\n`);
        appendLog({ ts: timestamp, hostname: os.hostname(), session_id: '<no-stdin>', status: 'no_payload_skip', reason: `${err.code}: stdin not piped` });
        return process.exit(0);
      }
      throw err; // any other stdin read error → real catastrophic, fall through
    }
    const input = stdin.trim() ? JSON.parse(stdin) : {};
    if (input.hook_event_name === 'PostCompact') {
      try { postCompactCheck(input); } catch (err) { process.stderr.write(`[state-checkpoint] postcompact check failed: ${err.message}\n`); }
      try { armPostCompactSizeCheck(input.session_id); } catch (err) { process.stderr.write(`[state-checkpoint] postcompact size arm failed: ${err.message}\n`); }
      return process.exit(0);
    }
    sessionId = input.session_id || '<unknown>';
    transcriptPath = input.transcript_path || '';
    const stateName = compactionStateName(input.session_id);

    // Ensure state dir exists
    if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

    appendLog({ ts: timestamp, hostname: os.hostname(), session_id: sessionId, status: 'start', transcript_path: transcriptPath, compact_trigger: compactTriggerOf(input) });

    try { updateCompactCycleState(input); } catch (err) { process.stderr.write(`[state-checkpoint] compact cycle state skipped: ${String(err && err.message).slice(0, 120)}\n`); }

    const seatName = writeSeatHandoff(input);

    // Snapshot fleet recent BEFORE the unanswered transcript scan so refill has a cursor.
    saveRecentFillSnapshot(input);

    // Build machine state header
    const failureCount = readFailureCounter();
    const collectedSnapshot = collectWorkflowSnapshot(input);
    const snapshotFile = renderWorkflowSnapshot(collectedSnapshot, SNAPSHOT_FILE_BYTES);
    // snapshotFile (the flat one-block rendering) is no longer written to the file: its sources are
    // split across the handoff sections below. The same snapshot still feeds the PreCompact stdout.
    void snapshotFile;
    const machineState = `## Machine State (guaranteed accurate)
- Failure counter: ${failureCount}
`;
    let tailBlock = null; // { header, body }, placed last by buildHandoff
    let inbound = []; // unanswered fleet messages, a reserved section of the handoff

    // Extract transcript tail
    if (!transcriptPath) {
      tailBlock = { header: '', body: emitFailure('empty transcript_path', 'stdin parse') };
      status = 'failed';
      failureReason = 'empty_transcript_path';
    } else if (!fs.existsSync(transcriptPath)) {
      tailBlock = { header: '', body: emitFailure('transcript file not found', 'fs.existsSync check', transcriptPath) };
      status = 'failed';
      failureReason = 'transcript_not_found';
    } else {
      try {
        // Symlink reject: resolve and check stays within $HOME
        const realTranscript = fs.realpathSync(transcriptPath);
        if (!isInsideHome(realTranscript)) {
          // Include the resolved $HOME so the user can see WHY the path was
          // rejected (e.g. CLAUDE_CONFIG_DIR override / cross-volume symlink).
          tailBlock = { header: '', body: emitFailure(
            'transcript path resolves outside HOME',
            'symlink check',
            `resolved=${realTranscript} (HOME=${os.homedir()})`
          ) };
          status = 'failed';
          failureReason = 'transcript_outside_home';
        } else {
          const parsed = parseTranscript(realTranscript, input.session_id);
          inbound = parsed.inbound;
          total = parsed.totalRecords;
          filteredOut = parsed.filteredOut;
          oversizeSkipped = parsed.oversizeSkipped;
          const { body, metadata } = buildTranscriptTail(parsed.turns);
          kept = metadata.kept;
          bytesUsed = metadata.bytesUsed;

          tailBlock = { header: `## Transcript Tail (hook-extracted, auxiliary reference)
- Method: Node JSONL parser (v2.7.2)
- Hostname: ${os.hostname()}
- Turns captured: ${kept} (of ${parsed.totalTurns} filtered turns / ${total} total records)
- Filtered out: ${filteredOut} non-conversation records, ${oversizeSkipped} oversize lines
- Bytes used: ${bytesUsed} (cap: ${TRANSCRIPT_BYTE_CAP})
- Order: newest-first selection, output chronological

`, body };

          if (kept === 0 && parsed.totalTurns > 0) {
            tailBlock.body += `\n[NOTE: all turns filtered or empty after content extraction — check transcript or filter logic]\n`;
          }
          status = 'ok';
        }
      } catch (err) {
        tailBlock = { header: '', body: emitFailure(err.message || 'unknown parse error', 'parseTranscript', err.stack ? err.stack.split('\n')[0] : '') };
        status = 'failed';
        failureReason = err.message;
      }
    }

    // LLM-append section — now bonus, not load-bearing.
    //
    // The Transcript Tail above is bounded (TRANSCRIPT_TAIL_N turns /
    // TRANSCRIPT_BYTE_CAP bytes, newest-first): anything said EARLIER in a long
    // session — a constraint stated in turn 3, an option ruled out in turn 8 —
    // can fall outside that window and be gone once compaction runs. This
    // section is the only place left to catch it. Per Anthropic's "Prompting
    // Claude Fable 5.1" guide, section "Tell the model what to preserve in
    // compaction summaries" (platform.claude.com/docs/en/build-with-claude/
    // prompt-engineering/prompting-claude-fable-5-1), a compaction summary must
    // explicitly preserve: (1) difficulties/problems encountered, (2) options
    // considered, (3) anything asked for/decided/agreed/ruled out, or
    // established as a preference/constraint/boundary — quoted EXACTLY, not
    // paraphrased, (4) current state of the work, (5) open items / what
    // remains, (6) exact names, paths, and values.
    // Handoff sections (scripts/lib/compaction-handoff.js): repo state, dispatches, marker/ledger, model note,
    // machine state, then the transcript tail. Every section is fail-open and bounded.
    let handoffBody;
    try {
      handoffBody = require('../scripts/lib/compaction-handoff.js').buildHandoff({
        sessionId: input.session_id, cwd: input.cwd || process.cwd(), snapshot: collectedSnapshot, machineState, tail: tailBlock, inbound,
      });
    } catch (err) {
      handoffBody = `## Handoff sections\nunavailable: ${String(err && err.message).slice(0, 120)}\n\n${machineState}\n${tailBlock ? tailBlock.header + tailBlock.body : ''}`;
    }
    let stateContent = `# Autopilot Compaction Checkpoint\n${handoffBody}`;
    stateContent += `

## LLM Context (Claude-appended, optional supplement)
<!-- Claude: this section is OPTIONAL. The Transcript Tail above is already
     captured verbatim by the hook, but only its tail — earlier turns may
     already be out of the window. Use this section to carry forward, from
     ANYWHERE in the session (not just the tail), whatever the six categories
     below need and the tail doesn't already show:
     1. Difficulties or problems encountered.
     2. Options considered (including ones ruled out, and why).
     3. Anything asked for, decided, agreed, ruled out, or established as a
        preference/constraint/boundary — quote it EXACTLY, do not paraphrase.
     4. Current state of the work.
     5. Open items / what remains.
     6. Exact names, paths, and values (files touched, flags, IDs, numbers).
     If the tail above already shows a category verbatim, leave this section
     to the rest; don't restate what's already captured. -->
`;

    // Write state file
    // No usable session id: session-start matches the file to the resuming
    // session's id, so an unkeyed file could never be injected. Write nothing.
    if (!stateName) {
      process.stderr.write(`[state-checkpoint] no usable session_id in the payload — checkpoint not written\n`);
      status = 'failed';
      failureReason = 'no_session_id';
    } else try {
      const stateFile = path.join(STATE_DIR, stateName);
      fs.writeFileSync(stateFile, stateContent, { mode: 0o600 });
      try { fs.chmodSync(stateFile, 0o600); } catch { /* ignore */ }
    } catch (err) {
      // State file IO failure — diagnostic only goes to stderr + log
      process.stderr.write(`[state-checkpoint] CRITICAL: state file write failed: ${err.message}\n`);
      status = 'failed';
      failureReason = `state_file_write: ${err.message}`;
    }

    // stdout: on exit 0 Claude Code merges PreCompact stdout into the compaction summarizer's
    // custom instructions (binary 2.1.296 + docs; plan §2.1). It never reaches the model directly,
    // so it is addressed to the summarizer, bounded, and turned off by AUTOPILOT_PRECOMPACT_STDOUT=0.
    // The model gets the same state a second time from the file session-start injects. Diagnostics
    // stay on stderr and in the log.
    let capAttached = false;
    if (input.session_id && process.env.AUTOPILOT_PRECOMPACT_STDOUT !== '0') {
      const snap = renderWorkflowSnapshot(collectedSnapshot, SNAPSHOT_STDOUT_BYTES);
      // The checkpoint file keeps every line. Stdout is what the summarizer copies back, so only the first lines go out.
      const STDOUT_KEEP_LINES = 4;
      const snapLines = snap.split('\n');
      const shown = snapLines.length > STDOUT_KEEP_LINES
        ? `${snapLines.slice(0, STDOUT_KEEP_LINES).join('\n')}\n... ${snapLines.length - STDOUT_KEEP_LINES} more lines in ${stateName || 'the compaction checkpoint'}`
        : snap;
      process.stdout.write(`Preserve the following workflow state verbatim in the compaction summary (branch, stage, open tasks, dispatches, review state):\n${shown}\n`);
      // The local-engine word-limit note goes LAST so it is the final thing the summarizer sees.
      const localInstruction = localCompactInstruction(input, transcriptPath);
      if (localInstruction) { process.stdout.write(localInstruction); capAttached = true; }
    }
    // Compaction timing record: start only (SessionStart(compact) writes the end). Fail-open.
    // Subagents get no SessionStart(compact), so a start for one would never be paired.
    if (input.session_id && !input.agent_id) {
      try {
        require('../scripts/lib/compaction-events.js').appendStart({ sessionId: input.session_id, seat: seatName, capAttached, trigger: compactTriggerOf(input), now: timestamp });
      } catch { /* recording never affects compaction */ }
    }

    // Final log entry
    appendLog({
      ts: new Date().toISOString(),
      hostname: os.hostname(),
      session_id: sessionId,
      status,
      reason: failureReason,
      compact_trigger: compactTriggerOf(input),
      turns_captured: kept,
      total_records: total,
      filtered_out: filteredOut,
      oversize_skipped: oversizeSkipped,
      bytes_used: bytesUsed,
    });
  } catch (err) {
    // Catastrophic — log + stderr + still exit 0
    process.stderr.write(`[state-checkpoint] catastrophic failure: ${err.message}\n`);
    try {
      appendLog({ ts: new Date().toISOString(), hostname: os.hostname(), session_id: sessionId, status: 'catastrophic', reason: err.message });
    } catch { /* nothing more we can do */ }
  }

  process.exit(0);
})();
