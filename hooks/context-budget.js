#!/usr/bin/env node
/**
 * context-budget — PostToolUse * (default-on since v2.35.15; opt-in v2.32.27–v2.35.14)
 *
 * Measures the REAL context size (last assistant `message.usage` in the
 * transcript: input + cache_read + cache_creation) and nudges/directs session
 * splitting at thresholds. Born of the 2026-07-14 transcript study: 96%+ of
 * all tokens were cache_read on ever-growing depth-0 sessions (1.12B-token
 * single session worst case) — context cost ≈ length × remaining messages,
 * quadratic in session length. The removed suggest-compact hook counted tool
 * calls (a proxy); this hook reads the actual curve.
 *
 * Tiers (defaults; override via ~/.autopilot/config.json context_budget
 * {t1,t2,step,mode} (t1 is parse cadence only) or env AUTOPILOT_CONTEXT_BUDGET_T1/T2/STEP/MODE):
 *  - Per-model tiers (BL-0205): context_budget.per_model {"<model glob>": {t1,t2}}, matched against the live
 *    file's model.id (most literal characters wins; no match or no id keeps the top-level tiers; env T1/T2
 *    still beat it). See scripts/lib/config-path.js.
 *  - Defaults are ABSOLUTE (100k/150k) whatever the window: cost is turns x context, so a 1M
 *    window does not move them up. Only a window smaller than 200K scales them down.
 *  - There is no T1 reminder (removed: it only ever reached the user, never the model). `t1` (100k) is still read: from
 *    that size on the hook parses the transcript on every call (see Cost control).
 *  - T2 (150k) and T3 (default 70% of an exactly known window, only above t2; config t3 / env
 *    AUTOPILOT_CONTEXT_BUDGET_T3): a fixed land checklist (what the session holds that is not yet in the
 *    repo, where it goes, then /handoff) delivered as a prompt — stderr plus additionalContext, exit 0,
 *    never a block (2026-12, Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ). The first fire per tier and cycle is
 *    recorded in the state file (`landFire`); hooks/context-land-gate.js (Stop) then PROMPTS at most once
 *    per session per tier until a handoff newer than the fire exists, and never blocks. The resident
 *    seat keeps the state-file wording and is never gated. For a known window
 *    T2 = compaction point x t2_ratio. Only when that exceeds point - 33000 - gap (gap default 17000; and that value is positive) does the cap bind: T2 becomes point - 33000 - gap (200k -> 150k, 250k -> 200k, autoCompactWindow 320k -> 270k); the one exception is a 1M model whose point is at most 200k, which becomes round((point - 33000) x t2_ratio) (autoCompactWindow 200k -> 141950). Uncapped cases stay on the formula (1M with none set -> 850k). T1 is pulled below T2 if the cap leaves it at or above. Env T2 wins. For T2 to remind BEFORE compaction,
 *    t2 + gap <= window - 33000 (session-start warns otherwise).
 *  - soft_trigger (default 200k) / hard_trigger (default 260k): at/above soft_trigger and below both the hard
 *    trigger and the seat's land T2, the T2 land path fires with the threshold swapped to soft_trigger — same
 *    checklist, the fire and the nag keyed to `soft` with thr = the threshold actually used. soft_trigger 0
 *    keeps the old record-only behaviour; a land T2 at/below soft_trigger keeps the plain T2 path (no duplicate).
 *  - Re-reminder throttle is per TOKEN STEP, not per call: a tier refires only after context
 *    grew >= step (default 50000; config context_budget.step / env AUTOPILOT_CONTEXT_BUDGET_STEP)
 *    since that tier's last fire; the context at last fire lives in the state file
 *    (lastT2Context/lastT3Context). step 0 = remind on every call past the threshold.
 *    mode "once" (config context_budget.mode / env AUTOPILOT_CONTEXT_BUDGET_MODE=once): each tier speaks at most
 *    once per session, however far context grows; flags onceT2Fired/onceT3Fired in the same state file, never
 *    cleared by a drop below the threshold. The default mode (warn) is unchanged.
 *    PostToolUse paste (T2/T3 each a layer): the first reminder of a layer is the full text. Later reminders
 *    of the same layer are one line (tier, current usage, handoff still missing) and only after context grew by
 *    AUTOPILOT_CONTEXT_BUDGET_NAG_INTERVAL (default 20000) since the last reminder of that layer. A handoff the
 *    Stop gate already accepts as newer than that layer's fire (scripts/lib/handoff-note-validate.js gateStatus,
 *    same comparison as hooks/context-land-gate.js) silences the layer until the next one. Each real reminder
 *    appends one line to <state dir>/<sid>.remind.log. A corrupt state file logs one line and exits 0 with no paste.
 *    Two restart rules: context falling by >= step since the last reminder starts a new count,
 *    and context dropping below a tier's threshold resets that tier (the next climb reminds).
 *    PostToolUse cannot deny and /clear is a USER action — no pretend
 *    enforcement (MiniMax panel finding). T3 deny tier deliberately DEFERRED
 *    until warn-mode calibration exists (see plan §Out of scope).
 *
 * Restart-loop guards (2026-12-02): a live total of 0 (published right after a compaction) is not a measurement, so it
 * never resets a tier or clears a land fire. A session SessionStart marked fresh (startup / clear) gets no T2 for
 * 30 minutes (`freshAt`; resume drops it). T2 percentages are stated against the compaction point T2 is computed from.
 *
 * Cost control: below T1 the transcript is parsed only every 5th call; at/after
 * T1, every call (burst-overshoot finding). State (call counters, last-fire
 * marks) lives in ~/.autopilot/context-budget/<sid>.json — host-stable, NOT
 * TMPDIR (docker-exec visibility); corrupt state ⇒ one remind-log line, no reminder, exit 0.
 * State fields knownAcw/knownAcwModel (the seat's autoCompactWindow and the model it was read
 * for) are read by fleet — notify fleet before renaming them.
 *
 * Default-on (since v2.35.15, no enabling step). Opt out: context_budget.mode=off in ~/.autopilot/config.json or
 * AUTOPILOT_CONTEXT_BUDGET_MODE=off (case-insensitive; any other value is warned about and ignored).
 * Config problems (unknown mode, t1 >= t2, a user-set t2 past the compaction point of a <200K window) are
 * written once per session to stderr; they never change a threshold and never make the hook fail.
 * Post-compact (BL-0271): state-checkpoint arms one check per PostCompact in this state file. The next
 * time a fresh statusline live total is readable, that total is recorded. Above
 * context_budget.post_compact_warn (default 100000; 0 disables; env
 * AUTOPILOT_CONTEXT_BUDGET_POST_COMPACT_WARN) one owner advisory fires. The check never changes
 * compaction. A missing live total leaves the check armed and exits 0. A live file written before
 * the arm (postCompactArmedAt, ms) is the pre-compaction value and is skipped until a newer one lands.
 * State file updates run under a short lock (<state>.lock via scripts/lib/jsonl-store.js) shared with
 * the arm; an unobtainable lock fails open (unlocked, exit 0).
 * Fail-open: any error ⇒ exit 0. Separate state/script from
 * orchestrator-edit-gate (single-crash isolation, panel finding).
 *
 * v2.36.1 (P2): the statusline live file (scripts/lib/live-state-dir.js) publishes the
 * REAL context window and total_input_tokens, so when it is present and fresh the window
 * is READ, not inferred — inferWindowTokens/scaleTiers-by-ratchet stay as the fallback for
 * when no usable live file exists (absent, stale >120s, wrong schema_version, malformed).
 * Transcript `message.model` carries no `[1m]` suffix (same string for 200K and 1M
 * variants); `[1m]` exists only on the live file's `model.id`. With no live file there
 * is no window signal in the transcript — do not invent a CLAUDE_* window env var.
 * State dir also moves under the resolved live base (`<base>/context-budget/`) unless
 * AUTOPILOT_CONTEXT_BUDGET_DIR is set; with no RAM-backed base, resolveLiveDir()'s own SSD
 * fallback IS ~/.autopilot, so the no-live-file path is byte-for-byte v2.36.0.
 */

'use strict';

const fs = require('fs');
const { readContextBudget, applyPerModel, normWindowOverride, perModelWindow } = require('../scripts/lib/config-path.js');
const path = require('path');
const {
  lockStateFile, sessionIdOf, stateDirOf, appendPostCompactHistory, sessionHandoffPath, storeSeat, ownerMember, readContextTokens, readContextUsage, budgetDecision, inferWindowTokens, scaleTiers, tiersForKnownWindow, unreachableT2Warning, BASE_WINDOW, noteSkillLanding, trackNote, noteCovers,
} = require('./context-budget-lib.js');
const { sanitizeSessionId, readLive } = require('../scripts/lib/live-state-dir.js');
const { liveBase } = require('./live-session-lib.js');
const { resolveFleetSeat } = require('./_shared/fleet-seat.js');
const { writeLiveRecord } = require('../scripts/statusline-live-tee.js');
const autocompact = require('../scripts/lib/autocompact-window.js');
const seatAuto = require('./lib/seat-auto-restart.js');

const PARSE_EVERY_BELOW_T1 = 5;

// One stderr line per distinct config problem per session (the state file remembers which were said).
function warnOnce(st, text) {
  if (!text) return;
  if (!st.warned || typeof st.warned !== 'object') st.warned = {};
  if (st.warned[text]) return;
  st.warned[text] = true;
  process.stderr.write(`context-budget config: ${text}\n`);
}

// Writer/reader parity (plan §2.5): session id via sessionIdOf (context-budget-lib.js), shared with the land gate.
const getSessionId = sessionIdOf;

// session (default) or resident. Unknown values are ignored, same as an unknown mode.
// Env AUTOPILOT_CONTEXT_BUDGET_SEAT beats the config. FLEET_LIFETIME is not consulted.
function normSeat(raw, where, warnings) {
  if (raw === undefined || raw === null || raw === '') return null;
  const seat = String(raw).trim().toLowerCase();
  if (seat === 'session' || seat === 'resident') return seat;
  warnings.push(`context_budget seat "${raw}" (${where}) is not session|resident, so it is ignored and the seat stays session`);
  return null;
}

const POST_COMPACT_WARN_DEFAULT = 100_000;

// Positive integer, or 0 (disabled). Anything else is ignored so the caller keeps the default.
function normPostCompactWarn(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

function loadConfig() {
  // One parse of context_budget (config + env), shared with the SessionStart budget warning:
  // scripts/lib/config-path.js readContextBudget. seat and post_compact_warn are read here (BL-0271).
  const parsed = {};
  const cfg = readContextBudget({ parsedOut: parsed });
  cfg.seat = 'session';
  cfg.postCompactWarn = POST_COMPACT_WARN_DEFAULT;
  try {
    const cb = parsed.contextBudget;
    if (cb && typeof cb === 'object') {
      const fromConfig = normSeat(cb.seat, 'config', cfg.warnings);
      if (fromConfig) cfg.seat = fromConfig;
      const warn = normPostCompactWarn(cb.post_compact_warn);
      if (warn !== null) cfg.postCompactWarn = warn;
      const win = normWindowOverride(cb.window);
      if (win !== null) cfg.windowOverride = win;
    }
  } catch { /* a malformed section keeps session and the default post-compact threshold */ }
  const fromEnv = normSeat(process.env.AUTOPILOT_CONTEXT_BUDGET_SEAT, 'env AUTOPILOT_CONTEXT_BUDGET_SEAT', cfg.warnings);
  if (fromEnv) cfg.seat = fromEnv;
  const winEnv = normWindowOverride(process.env.AUTOPILOT_CONTEXT_WINDOW);
  if (winEnv !== null) cfg.windowOverride = winEnv; // env beats config
  const warnEnv = normPostCompactWarn(process.env.AUTOPILOT_CONTEXT_BUDGET_POST_COMPACT_WARN);
  if (warnEnv !== null) cfg.postCompactWarn = warnEnv;
  return cfg;
}

const WRITER_ID = 'context-budget';
const BASE_WINDOW_TOKENS = 200_000;
const ONE_M = 1_000_000;

// Mods P1W W2f: when the host status line does not keep `<live>/context/<sid>.json` fresh,
// derive it from the transcript's last usage row (same schema as scripts/statusline-live-tee.js,
// plus `writer` / `window_source`). `fresh` is readLive's verdict (<=120 s, schema 1). A fresh
// file that this writer did not author is the status line's: never overwritten. Window: a
// status-line window ever seen for this session (st.knownWindow, or a stale status-line file
// still on disk) > observed context above 200K (so 1M) > unknown (pct null; tokens still written).
function maybeWriteLive(base, sid, tpath, st, fresh) {
  if (fresh && fresh.writer !== WRITER_ID) return;
  const usage = readContextUsage(tpath);
  if (usage === null) return;
  let window = Number.isFinite(st.knownWindow) && st.knownWindow > 0 ? st.knownWindow : null;
  if (window === null) {
    // Same validation as the inference branch (schema 1, parseable written_at, not our own echo,
    // positive window): an unvalidated file must not become the remembered window here either.
    const w = readStaleWindow(base, sid);
    if (w !== null) { window = w; st.knownWindow = w; }
  }
  let windowSource = 'statusline';
  if (window === null) {
    const peak = Math.max(usage.tokens, Number.isFinite(st.observedMax) ? st.observedMax : 0);
    if (peak > BASE_WINDOW_TOKENS) { window = ONE_M; windowSource = 'observed'; } else windowSource = 'unknown';
  }
  const record = {
    schema_version: 1,
    session_id: sid,
    written_at: new Date().toISOString(),
    writer: WRITER_ID,
    window_source: windowSource,
    model: {},
    context_window: {
      context_window_size: window,
      used_percentage: window ? Math.round((usage.tokens / window) * 100) : null,
      total_input_tokens: usage.tokens,
      current_usage: usage.parts,
    },
  };
  writeLiveRecord(base, record);
}

// The context window of THIS session's status-line live file regardless of its age (readLive
// applies the 120 s cap; a window does not go stale). Null when the file is absent, malformed,
// not schema 1, authored by this hook, or carries no positive window.
function readStaleWindow(base, sid) {
  const rec = readLive(base, sid, { kind: 'main', maxAgeMs: Number.MAX_SAFE_INTEGER });
  if (!rec || rec.writer === WRITER_ID || !rec.context_window) return null;
  const w = rec.context_window.context_window_size;
  return Number.isFinite(w) && w > 0 ? w : null;
}

// The model id of this session's status-line live file regardless of its age; null when unavailable.
function readStaleModel(base, sid) {
  const rec = readLive(base, sid, { kind: 'main', maxAgeMs: Number.MAX_SAFE_INTEGER });
  if (!rec || rec.writer === WRITER_ID || !rec.model) return null;
  return typeof rec.model.id === 'string' && rec.model.id ? rec.model.id : null;
}

// BL-0205: context_budget.per_model tiers for the model id remembered in state (live file model.id).
// No model id or no match leaves cfg as is; new config warnings are said once per session.
function applyModelTiers(st, cfg) {
  const next = applyPerModel(cfg, st.knownModel);
  if (next !== cfg) for (const w of (next.warnings || []).slice((cfg.warnings || []).length)) warnOnce(st, w);
  return next;
}

function freshState() {
  return { calls: 0, lastT2Context: 0, lastT3Context: 0, lastContext: 0, observedMax: 0 };
}
// Absent ⇒ start clean. Unreadable or not a state object ⇒ fail open (caller logs and does not remind).
function loadState(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, st: freshState() };
    return { ok: false };
  }
  try {
    const st = JSON.parse(raw);
    if (st && typeof st === 'object' && Number.isFinite(st.calls)) return { ok: true, st };
  } catch { /* corrupt */ }
  return { ok: false };
}

// The seat's autoCompactWindow (env / settings, via scripts/lib/autocompact-window.js), read once per session and kept
// in the state file: value 0 = none set. Returns { value, source, scope } from resolve() so callers can tell an
// env or per-model value (which wins) from a settings default (which a per-model config may override).
// T2 is a share of this compaction point, or of the model window when none is set.
function acwOf(st, payload) {
  const model = st.knownModel || null;
  if (!st.knownAcwResolved || (st.knownAcwModel || null) !== model) {
    let v = 0, source = null, scope = null;
    try {
      const aw = require('../scripts/lib/autocompact-window.js');
      const cwd = (payload && typeof payload.cwd === 'string' && payload.cwd) || process.cwd();
      const r = aw.resolve({ projectDir: process.env.CLAUDE_PROJECT_DIR || cwd, model: aw.canonicalModel(model) });
      if (r && Number.isFinite(r.configured) && r.configured > 0) { v = r.configured; source = r.source || null; scope = r.scope || null; }
    } catch { /* unreadable settings: no autoCompactWindow */ }
    st.knownAcw = v;
    st.knownAcwSource = source;
    st.knownAcwScope = scope;
    st.knownAcwResolved = true;
    st.knownAcwModel = model;
  }
  return { value: st.knownAcw, source: st.knownAcwSource || null, scope: st.knownAcwScope || null };
}

// Single ACW precedence rule, used by BOTH the live/statusline path and the
// inference path's knownAcw(): a per-model autoCompactWindow wins only when
// resolve() returned no value or a settings 'default'; env and model-specific
// resolve() values always win. The per-model entry is consulted regardless of
// whether it also carries a window. Returns the effective ACW or undefined.
function effectiveAcw(cfg, model, acwRes) {
  const pm = perModelWindow(cfg, model);
  const pmAcw = pm && Number.isFinite(pm.autoCompactWindow) ? pm.autoCompactWindow : undefined;
  const v = acwRes && Number.isFinite(acwRes.value) ? acwRes.value : 0;
  if (pmAcw !== undefined && (!(v > 0) || acwRes.scope === 'default')) return pmAcw;
  return v > 0 ? v : undefined;
}


// (compaction / clear): the next climb past it is a NEW cycle and must remind at once.
function resetBelowTiers(st, contextTokens, cfg) {
  if (contextTokens < cfg.t2) { st.lastT2Context = 0; clearLandFire(st, 't2'); clearNagTier(st, 't2'); }
  if (contextTokens < cfg.t3) { st.lastT3Context = 0; clearLandFire(st, 't3'); clearNagTier(st, 't3'); }
  if (Number.isFinite(cfg.softTrigger) && contextTokens < cfg.softTrigger) {
    clearLandFire(st, 'soft');
    clearNagTier(st, 'soft');
  }
}

// Land gate (hooks/context-land-gate.js): the first directive fire of a tier in a cycle records its time here;
// the Stop hook compares it with the handoff file's mtime. A refire inside the same cycle never re-arms the gate
// (the tier's fire stays until a handoff is seen or the context falls back under the threshold).
function recordLandFire(st, d, contextTokens, tiers) {
  if (!d || !d.land) return;
  if (!st.landFire || typeof st.landFire !== 'object') st.landFire = {};
  if (st.landFire[d.tier]) return;
  // thr = the effective land threshold of this session (per-model / window scaled), so the Stop gate can
  // tell a live T2/T3 from a stale fire without recomputing the tiers.
  const thr = tiers && Number.isFinite(tiers[d.tier]) ? tiers[d.tier] : undefined;
  st.landFire[d.tier] = { at: Date.now(), ctx: contextTokens, thr, blocks: 0, done: false };
}
// A freshly started session (SessionStart startup / clear stamps `freshAt`) is not asked to land at T2 for this long:
// a seat whose startup size is already near T2 would otherwise hand off minutes after every restart. T3 still applies.
const FRESH_GRACE_MS = 30 * 60 * 1000;
// Grace holds a fresh session off T2 only while context is still under the soft trigger.
// At or above soft_trigger the seat is past the quiet start, so the land path runs.
// Release conditions (any one; growth = context_budget.fresh_grace_growth). A decision `d` of tier t2 only exists when the
// context is already at the T2 threshold, so passing it through never clears a low-usage seat.
//  - context at or above the soft trigger;
//  - growth of cfg.freshGraceGrowth since the first measurement of this fresh window (the baseline is tied to freshAt, so a
//    new window restarts it; 0 disables the growth release).
// Both release paths are the NEW early paths, so they only apply to a seat that passes the switch order: global
// context_budget.auto_restart must be true, the seat must not be in auto_restart_exclude (beats the whitelist), and it must
// be on the non-empty auto_restart_include whitelist (empty = no seat). Any other seat stays held for the whole grace.
function holdFreshT2(st, d, contextTokens, softTrigger, cfg, member) {
  const inGrace = Date.now() - st.freshAt < FRESH_GRACE_MS;
  if (inGrace && st.freshBaseAt !== st.freshAt) { st.freshBaseAt = st.freshAt; delete st.freshBase; }
  if (inGrace && !Number.isFinite(st.freshBase) && Number.isFinite(contextTokens) && contextTokens > 0) st.freshBase = contextTokens;
  if (!d || d.tier !== 't2' || !inGrace) return d;
  const soft = Number.isFinite(softTrigger) ? softTrigger : 200_000;
  if (Number.isFinite(contextTokens) && contextTokens >= soft) return d;
  const held = { tier: null, message: null };
  if (!cfg || cfg.autoRestart !== true) return held;
  const m = seatAuto.memberOf(member);
  const excl = Array.isArray(cfg.autoRestartExclude) ? cfg.autoRestartExclude : [];
  if (m && excl.some((x) => seatAuto.memberOf(x) === m)) return held;
  if (!seatAuto.seatIncluded(cfg, member)) return held;
  const growth = cfg && Number.isFinite(cfg.freshGraceGrowth) ? cfg.freshGraceGrowth : 50_000;
  if (growth > 0 && Number.isFinite(contextTokens) && Number.isFinite(st.freshBase) && contextTokens - st.freshBase >= growth) return d;
  return held;
}
// Soft trigger: record landFire.soft on every call at/above soft_trigger (thr = soft_trigger; the
// below-land-T2 prompt that reuses the T2 land path via withHard updates thr to the threshold it
// actually used, without rewriting `at`). Stop (context-land-gate) asks; PostToolUse prompts when
// the decision fires.
function noteSoft(st, contextTokens, cfg) {
  if (!(cfg.softTrigger > 0) || contextTokens < cfg.softTrigger) return;
  recordLandFire(st, { tier: 'soft', land: true }, contextTokens, { soft: cfg.softTrigger });
}
// Hard trigger uses the current T2 land path when the window-scaled T2 is still above this context.
// The soft trigger takes the same path one notch earlier: at/above soft_trigger (default 200k) but
// below the hard trigger and the seat's land T2, the decision's t2 becomes soft_trigger, so the same
// land checklist fires with the soft threshold in the text and the soft key in the nag/fire state.
// soft_trigger 0/disabled keeps the old record-only behaviour; a land T2 at/below soft_trigger keeps
// the plain T2 path (no duplicate prompt).
function withHard(decisionCfg, contextTokens, cfg) {
  const swap = cfg.hardTrigger > 0 && contextTokens >= cfg.hardTrigger
    ? cfg.hardTrigger
    : cfg.softTrigger > 0 && contextTokens >= cfg.softTrigger ? cfg.softTrigger : 0;
  if (!(swap > 0) || contextTokens < swap) return decisionCfg;
  if (!(decisionCfg.t2 > swap) || !(contextTokens < decisionCfg.t2)) return decisionCfg;
  return { ...decisionCfg, t2: swap, t3: 0 };
}
function clearLandFire(st, tier) {
  if (st.landFire && st.landFire[tier]) delete st.landFire[tier];
}
// A below-land-T2 prompt (soft/hard trigger under the seat's land T2) keys its fire to landFire.soft:
// thr is the threshold the prompt actually used (soft_trigger or hard_trigger), so the Stop gate's
// staleness check compares against the real one. An existing fire keeps its `at` (the cycle start).
function recordSoftFire(st, contextTokens, thr) {
  if (!st.landFire || typeof st.landFire !== 'object') st.landFire = {};
  if (!st.landFire.soft || typeof st.landFire.soft !== 'object') {
    st.landFire.soft = { at: Date.now(), ctx: contextTokens, blocks: 0, done: false };
  }
  if (Number.isFinite(thr)) st.landFire.soft.thr = thr;
}

// Repeat gap for a PostToolUse reminder that is not the first of its tier. Env overrides the constant.
const NAG_INTERVAL_DEFAULT = 20_000;
function nagInterval() {
  const raw = process.env.AUTOPILOT_CONTEXT_BUDGET_NAG_INTERVAL;
  if (raw === undefined || raw === null || String(raw).trim() === '') return NAG_INTERVAL_DEFAULT;
  if (!/^\s*\d+\s*$/.test(String(raw))) return NAG_INTERVAL_DEFAULT;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= 0 ? n : NAG_INTERVAL_DEFAULT;
}
function clearNagTier(st, tier) {
  if (st.nag && st.nag[tier]) delete st.nag[tier];
}
function remindLog(stDir, sid, line) {
  try { fs.appendFileSync(path.join(stDir, `${sid}.remind.log`), `${line}\n`); } catch { /* the log never breaks the hook */ }
}
// Same store judgement as hooks/context-land-gate.js: gateStatus, then noteCovers.
function handoffLanded(st, seat, triggerAt) {
  if (!seat || !Number.isFinite(triggerAt)) return false;
  try {
    const { gateStatus } = require('../scripts/lib/handoff-note-validate.js');
    const gate = gateStatus(seat);
    return noteCovers(st, gate, triggerAt);
  } catch { return false; }
}
// A T2 decision below the window land T2 is the soft/hard trigger swap. Its land time lives on
// landFire.soft (noteSoft, recordSoftFire), and resetBelowTiers drops nag.soft whenever context is
// still under soft_trigger. Key that nag as soft so the same cycle throttles and a newer handoff
// can silence it.
function remindTierKey(d, contextTokens, landTiers) {
  if (d && d.tier === 't2' && landTiers && Number.isFinite(landTiers.t2) && contextTokens < landTiers.t2) return 'soft';
  return d ? d.tier : null;
}
// null ⇒ do not paste. Otherwise {tier, kind, text} with kind 完整段 or 一行.
function consumeRemind(st, d, contextTokens, landTiers) {
  if (!d || (d.tier !== 't2' && d.tier !== 't3') || !d.message) return null;
  const tier = remindTierKey(d, contextTokens, landTiers);
  if (!st.nag || typeof st.nag !== 'object') st.nag = {};
  if (!st.nag[tier] || typeof st.nag[tier] !== 'object') st.nag[tier] = {};
  const rec = st.nag[tier];
  const landAt = st.landFire && st.landFire[tier] && Number.isFinite(st.landFire[tier].at) ? st.landFire[tier].at : null;
  if (!Number.isFinite(rec.at)) rec.at = landAt !== null ? landAt : Date.now();
  const triggerAt = landAt !== null ? Math.min(landAt, rec.at) : rec.at;
  if (handoffLanded(st, storeSeat(), triggerAt)) return null;
  if (!Number.isFinite(rec.lastTokens)) {
    rec.lastTokens = contextTokens;
    return { tier, kind: '完整段', text: d.message };
  }
  if (contextTokens - rec.lastTokens >= nagInterval()) {
    rec.lastTokens = contextTokens;
    const k = Math.round(contextTokens / 1000);
    return { tier, kind: '一行', text: `${String(d.tier).toUpperCase()} 目前 ${k}k tokens，還沒交 handoff` };
  }
  return null;
}
// Writes the reminder when consumeRemind allows it. Always returns 0.
// Post-2026-12 (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ): T2/T3 never blocks — the paste is delivered
// through additionalContext (the model sees it) plus one stderr line, and the return stays 0.
function applyRemind(st, d, contextTokens, sid, stDir, cfg, landTiers, decisionCfg) {
  const shaped = consumeRemind(st, d, contextTokens, landTiers);
  if (!shaped) return 0;
  const text = shaped.text;
  // A t2 decision under the seat's land T2 is the soft/hard trigger swap: its fire keys to
  // landFire.soft with the threshold actually used, never a landFire.t2 that resetBelowTiers
  // would clear on every later call under the land T2. The step mark belongs to the same key:
  // a soft-keyed fire must NOT spend lastT2Context. resetBelowTiers zeroes that mark on every
  // call under the land T2 anyway, so the soft fire's write only ever survives into the NEXT
  // call — and when that call crosses the land T2 within one step (50k default), the stale mark
  // step-throttles the real checklist prompt to silence: the seat goes quiet exactly at the land
  // threshold, the last prompt before compaction (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6: the 200k
  // prompt must not delay the 300k one; the soft cadence is the 20k nag interval, not the step).
  const fireTier = remindTierKey(d, contextTokens, landTiers) === 'soft' ? 'soft' : d.tier;
  if (fireTier === 't2') st.lastT2Context = contextTokens;
  else if (d.tier === 't3') st.lastT3Context = contextTokens;
  process.stderr.write(`${text}\n`);
  remindLog(stDir, sid, `${shaped.tier} chars=${text.length} ${shaped.kind}`);
  onceMark(st, cfg, d);
  if (d.advisory) { emitInjected(text); return 0; }
  if (fireTier === 'soft') {
    if (d.land) recordSoftFire(st, contextTokens, decisionCfg && Number.isFinite(decisionCfg.t2) ? decisionCfg.t2 : undefined);
  } else {
    recordLandFire(st, d, contextTokens, landTiers);
  }
  emitInjected(text); // T2/T3: prompt only, never a block — the paste reaches the model through additionalContext.
  if (st.landFire && st.landFire[fireTier]) {
    if (!st.tierPrompted || typeof st.tierPrompted !== 'object') st.tierPrompted = {};
    st.tierPrompted[fireTier] = true;
  }
  return 0;
}

// context_budget.mode "once" (BL-0309 gap 6): each tier speaks at most once per session. The flags live in the
// same state file as the step marks (onceT2Fired / onceT3Fired) and, unlike lastT2Context/lastT3Context, are NOT
// cleared when context falls back under the threshold. onceFilter only SUPPRESSES; onceMark sets the flag and is
// called at the point where a message is actually written, so a decision that is not delivered never spends the
// tier's one reminder. Any other mode returns the decision untouched / marks nothing.
function onceFilter(st, cfg, d) {
  if (cfg.mode !== 'once' || !d || !d.tier) return d;
  const key = d.tier === 't3' ? 'onceT3Fired' : 'onceT2Fired';
  return st[key] === true ? { tier: null, message: null } : d;
}
function onceMark(st, cfg, d) {
  if (cfg.mode !== 'once' || !d || !d.tier) return;
  st[d.tier === 't3' ? 'onceT3Fired' : 'onceT2Fired'] = true;
}

// A pending land fire whose handoff is already written (same judgement as the Stop gate:
// seat store via handoffLanded, else session handoff file newer than the fire) but the turn
// is still running: remind once on the next PostToolUse, then stay silent. One reminder per
// handoff note (file+ts), not per tier — a t2 fire and a soft fire covering the same note
// must not each speak. Prompt only — PostToolUse cannot block and this never changes the
// exit code (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6).
function remindHandoffLanded(st, sid, stDir, seat, handoffPath) {
  const fires = st.landFire && typeof st.landFire === 'object' ? st.landFire : null;
  if (!fires) return;
  const pending = ['t3', 't2', 'soft'].filter((tier) => fires[tier] && fires[tier].done !== true && Number.isFinite(fires[tier].at));
  if (!pending.length) return;
  const tier = pending[0];
  let key = null;
  let landed = false;
  if (seat) {
    landed = handoffLanded(st, seat, fires[tier].at);
    if (landed) {
      try {
        const gate = require('../scripts/lib/handoff-note-validate.js').gateStatus(seat);
        if (gate && gate.file && gate.ts) key = `${gate.file}@${gate.ts}`;
      } catch { /* fall back to the fire key below */ }
    }
  } else if (handoffPath) {
    try {
      const m = fs.statSync(handoffPath).mtimeMs;
      landed = m >= fires[tier].at;
      if (landed) key = `${handoffPath}@${m}`;
    } catch { landed = false; }
  }
  if (!landed) return;
  if (!key) key = `${tier}@${fires[tier].at}`;
  if (st.handoffLandedRemindKey === key) return;
  st.handoffLandedRemindKey = key;
  st.handoffLandedRemind = { tier, at: fires[tier].at, key };
  const text = '交接已寫好，結束這一輪，清對話會自動送。';
  process.stderr.write(`${text}\n`);
  remindLog(stDir, sid, `${tier} handoff-landed-remind`);
  emitInjected(text);
}

function saveState(file, st) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(st));
  fs.renameSync(tmp, file);
}

function emitInjected(message) {
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: `${message}`,
    },
  })}\n`);
}

// BL-0124: the effective auto-compact window, only when compaction is on and this context is
// already at T2 (the only place it matters; avoids settings reads on every tool call).
function autocompactForT2(contextTokens, t2, payload, model) {
  try {
    if (!(t2 > 0 && contextTokens >= t2)) return null;
    const projectDir = process.env.CLAUDE_PROJECT_DIR || (payload && typeof payload.cwd === 'string' ? payload.cwd : undefined);
    const r = autocompact.resolve({ projectDir, model });
    return r.enabled && Number.isFinite(r.configured) ? r.configured : null;
  } catch { return null; }
}

// Owner notice (the post-compaction check below), not a model instruction (P7a advisory bridge): one advisory row for
// the live mod, no additionalContext. AUTOPILOT_ADVISORY_BRIDGE_CONTEXT_BUDGET=inject restores the injection.
function emitT1(sid, message) {
  const sink = require('./_shared/advisory-sink.js');
  if (sink.advisoryMode('context_budget') === 'inject') { emitInjected(message); return; }
  if (!sink.writeAdvisory({ sid, kind: 'context-budget-t1', severity: 'info', text: message })) emitInjected(message);
}

// One measurement per PostCompact generation. liveTokens is the statusline total, or null when
// that file cannot be read. Null leaves the generation armed. The advisory uses the owner-notice channel (emitT1).
// stateDir (5th arg, optional; Fleet-Task 01MAYTB7W5ZSGPVS2T8K2JFXVD): when given, every successful
// measurement (gen > seen, finite liveTokens) ALSO appends one row to the append-only history
// <stateDir>/<sid>.history.jsonl — the state file keeps only the latest value, the history keeps the
// series. Absent stateDir ⇒ state only, no history.
function advisePostCompact(st, sid, liveTokens, cfg, stateDir) {
  const gen = Number.isFinite(st.postCompactGen) ? st.postCompactGen : 0;
  const seen = Number.isFinite(st.postCompactSeen) ? st.postCompactSeen : 0;
  if (!(gen > seen)) return;
  if (!Number.isFinite(liveTokens)) return;
  st.postCompactTokens = liveTokens;
  if (stateDir) {
    // Advance the seen marker only after the append succeeds: if the history
    // file is unwritable while the state file is, leaving seen behind lets the
    // next call retry this generation instead of losing its history row.
    if (!appendPostCompactHistory(stateDir, sid, { ts: new Date().toISOString(), gen, tokens: liveTokens })) return;
  }
  st.postCompactSeen = gen;
  const limit = cfg.postCompactWarn;
  if (!(limit > 0) || !(liveTokens > limit)) return;
  const message = `${liveTokens} tokens remain after compaction. A fresh conversation would start around 43K (the reporter's unverified figure). Update the state file or hand off.`;
  process.stderr.write(`${message}\n`);
  emitT1(sid, message);
}

// Current context token count from the statusline live file (never prefer cumulative total_input_tokens
// over the current-turn usage):
//   1. current_usage (input_tokens + cache_creation_input_tokens + cache_read_input_tokens) when present;
//   2. round(used_percentage * window / 100) when current_usage is absent and used_percentage + window are present;
//   3. total_input_tokens only when neither of the above is present.
// Zero/non-positive is treated as null (0 = published right after compaction, not a measurement).
function liveTotalOf(cw, window) {
  if (!cw || typeof cw !== 'object') return null;
  const cu = cw.current_usage;
  if (cu && typeof cu === 'object') {
    const hasField = Number.isFinite(cu.input_tokens)
      || Number.isFinite(cu.cache_creation_input_tokens)
      || Number.isFinite(cu.cache_read_input_tokens);
    if (hasField) {
      const sum = (Number.isFinite(cu.input_tokens) ? cu.input_tokens : 0)
        + (Number.isFinite(cu.cache_creation_input_tokens) ? cu.cache_creation_input_tokens : 0)
        + (Number.isFinite(cu.cache_read_input_tokens) ? cu.cache_read_input_tokens : 0);
      return sum > 0 ? sum : null;
    }
  }
  if (Number.isFinite(cw.used_percentage) && Number.isFinite(window) && window > 0) {
    const est = Math.round((cw.used_percentage * window) / 100);
    return est > 0 ? est : null;
  }
  return Number.isFinite(cw.total_input_tokens) && cw.total_input_tokens > 0 ? cw.total_input_tokens : null;
}

(function main() {
  let exitCode = 0;
  let releaseLock = () => {};
  try {
    // default-on since v2.35.15 (was opt-in); opt out with context_budget.mode=off or
    // AUTOPILOT_CONTEXT_BUDGET_MODE=off (loadConfig).
    let cfg = loadConfig();
    if (cfg.mode === 'off') process.exit(0);

    let payload = {};
    // fd 0, not '/dev/stdin': the device path throws ENXIO under piped spawns
    // (#6305 — the same trap that broke the removed suggest-compact hook).
    try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* fail-open */ }
    // Depth-0 only: subagent fires carry agent_id (SPIKE-1) and would read the
    // PARENT transcript anyway — a T2 exit-2 there would inject the handoff
    // directive into the wrong actor's stderr (pre-merge review finding).
    if (payload && payload.agent_id) process.exit(0);
    const fleetSeat = resolveFleetSeat(payload);
    const tpath = payload && payload.transcript_path;
    if (!tpath || typeof tpath !== 'string') process.exit(0);

    const sid = getSessionId(payload);
    const live = { base: liveBase() };
    const stDir = stateDirOf(live.base);
    const handoffPath = sessionHandoffPath(sid);
    const seatStore = storeSeat();
    const seatMember = Array.isArray(cfg.autoRestartInclude) && cfg.autoRestartInclude.length > 0 ? ownerMember() : '';
    fs.mkdirSync(stDir, { recursive: true });
    const stateFile = path.join(stDir, `${sid}.json`);
    // Serialise the load-modify-save of the state file with the PostCompact arm (state-checkpoint.js).
    // No lock inside ~1s ⇒ carry on unlocked (advisory hook, fail open). Released on every exit path.
    const rawRelease = lockStateFile(stateFile);
    let lockHeld = !!rawRelease;
    // Release exactly once (a second release could drop another process's lock): right after the save, or on exit.
    releaseLock = () => { if (lockHeld) { lockHeld = false; try { rawRelease(); } catch { /* ignore */ } } };
    process.on('exit', releaseLock);
    const loaded = loadState(stateFile);
    if (!loaded.ok) {
      remindLog(stDir, sid, '狀態檔壞掉');
      releaseLock();
      process.exit(0);
    }
    const st = loaded.st;
    noteSkillLanding(st, payload);
    st.calls += 1;
    for (const w of cfg.warnings || []) warnOnce(st, w);

    const liveRaw = readLive(live.base, sid, { kind: 'main' });
    // A file this hook wrote itself (W2f) is a derived echo of the transcript, not a status-line
    // window: it must never drive the "(statusline)" path.
    const liveMain = liveRaw && liveRaw.writer !== WRITER_ID ? liveRaw : null;
    // v2.36.2 diagnostic (state only, no behaviour): record how old the live file was at
    // hook time, so a T1/T2 that arrives WITHOUT "(statusline)" on a host that has the
    // writer can be attributed (stale tick vs absent file) after the fact. 2026-09-05:
    // two inference-path T2s on a 1M session whose live file was fresh seconds later.
    try {
      const liveFile = path.join(live.base, 'context', `${sid}.json`);
      const ageMs = Date.now() - fs.statSync(liveFile).mtimeMs;
      st.lastLive = { at: new Date().toISOString(), ageMs: Math.round(ageMs), present: liveMain !== null };
    } catch { st.lastLive = { at: new Date().toISOString(), ageMs: null, present: false }; }
    // v2.36.2: a window must be > 0 — `-1` produced a "-15300000% of the ~-0k window"
    // message and `0` silently reverted to the unscaled ceiling while still claiming
    // "(statusline)". A non-positive window is treated as absent (inference path).
    const liveWindow = liveMain && liveMain.context_window
      && Number.isFinite(liveMain.context_window.context_window_size)
      && liveMain.context_window.context_window_size > 0
      ? liveMain.context_window.context_window_size : null;
    // (b) A live value written before the compaction event (st.postCompactArmedAt) is the
    // pre-compaction size: drop its token total BEFORE any decision or state update reads it.
    // The window/model from the same record stay usable.
    const liveWrittenMs = liveMain ? Date.parse(liveMain.written_at) : NaN;
    const preCompactLive = Number.isFinite(st.postCompactArmedAt) && Number.isFinite(liveWrittenMs) && liveWrittenMs <= st.postCompactArmedAt;
    const liveTotal = liveMain && !preCompactLive
      ? liveTotalOf(liveMain.context_window, liveWindow) : null;
    const liveUsable = liveWindow !== null && liveTotal !== null;
    st.lastLive.used = liveUsable; // false also when present but the window/total was rejected (review 🟡)
    let measuredLive = null;

    if (liveUsable) {
      measuredLive = liveTotal;
      // v2.36.1 (P2): the live file gives the EXACT window — skip inferWindowTokens.
      // contextTokens defaults to the live total (free — the live file is already
      // parsed); only on the periodic parse cadence do we also read the transcript,
      // to guard against a live tick that lags a transcript row that already grew
      // past it (contextTokens = max(transcript, live total) when the transcript
      // row predates the live file's own written_at; otherwise the transcript row
      // is at least as fresh, so it is trusted directly).
      if (liveMain.model && typeof liveMain.model.id === 'string') st.knownModel = liveMain.model.id;
      cfg = applyModelTiers(st, cfg);
      const liveCfg = tiersForKnownWindow(cfg, liveWindow, fleetSeat, effectiveAcw(cfg, st.knownModel, acwOf(st, payload)));
      warnOnce(st, unreachableT2Warning(cfg, liveWindow));
      // v2.36.22: a session's context window never changes, so remember it. The live
      // file is written by the statusline, which stops ticking while the session waits
      // on a long background task — exactly when a long session is sitting above the
      // 200K-calibrated ceiling. Without this the stale-file fallback re-derives the
      // window from observed usage and fires a spurious T2 (2026-09-09: "threshold 150k"
      // on a 1M window at 21% used; the same shape as the 2026-09-05 note above).
      st.knownWindow = liveWindow;
      const mustParse = st.lastContext >= liveCfg.t1 || st.calls % PARSE_EVERY_BELOW_T1 === 0 || st.calls === 1;
      let contextTokens = liveTotal;
      if (mustParse) {
        const usage = readContextUsage(tpath);
        if (usage !== null) {
          const writtenMs = Date.parse(liveMain.written_at);
          const rowMs = usage.timestamp ? Date.parse(usage.timestamp) : NaN;
          if (Number.isFinite(writtenMs) && Number.isFinite(rowMs) && rowMs < writtenMs) {
            contextTokens = Math.max(usage.tokens, liveTotal);
          } else if (Number.isFinite(rowMs)) {
            contextTokens = usage.tokens; // transcript is at least as fresh as the live tick
          }
        }
      }
      st.lastContext = contextTokens;
      st.observedMax = Math.max(Number.isFinite(st.observedMax) ? st.observedMax : 0, contextTokens);
      trackNote(st, seatStore);
      resetBelowTiers(st, contextTokens, liveCfg);
      noteSoft(st, contextTokens, cfg);
      const liveDecisionCfg = withHard(
        { ...liveCfg, handoffPath, storeSeat: seatStore, windowSource: 'statusline', autocompactWindow: autocompactForT2(contextTokens, liveCfg.t2, payload, st.knownModel) },
        contextTokens, cfg,
      );
      const d = onceFilter(st, cfg, holdFreshT2(st, budgetDecision(
        { contextTokens, calls: st.calls, lastT2Context: st.lastT2Context, lastT3Context: st.lastT3Context },
        liveDecisionCfg,
      ), contextTokens, cfg.softTrigger, cfg, seatMember));
      const liveExit = applyRemind(st, d, contextTokens, sid, stDir, cfg, liveCfg, liveDecisionCfg);
      if (liveExit === 2) exitCode = 2; // unreachable: applyRemind never returns 2 since 2026-12 (prompt, do not block)
    } else {
      // Unchanged inference path: no usable live file (absent, stale, wrong
      // schema_version, or malformed) ⇒ v2.36.0 behaviour, byte-for-byte.
      // Transcript `message.model` is not a window source: it has no `[1m]`
      // suffix on real JSONL, so this branch stays on the observed-token ratchet.
      //
      // Window inference (v2.32.56): scale the 200K-calibrated defaults to the
      // window implied by the largest context this session has actually reached.
      // Applied to the mustParse gate too, so the cheap path uses the same tiers.
      // BL-0091: a hook with no memory yet (fresh state, first call after a long tool call)
      // still has this session's own stale status-line file on disk. Its window never changes,
      // so adopt it: only the freshness of the token total is in doubt, and that comes from
      // the transcript on this branch.
      if (!(Number.isFinite(st.knownWindow) && st.knownWindow > 0)) {
        const staleWindow = readStaleWindow(live.base, sid);
        if (staleWindow !== null) st.knownWindow = staleWindow;
      }
      if (typeof st.knownModel !== 'string' || !st.knownModel) {
        const staleModel = readStaleModel(live.base, sid);
        if (staleModel !== null) st.knownModel = staleModel;
      }
      cfg = applyModelTiers(st, cfg);
      // No statusline window: an explicit override (env AUTOPILOT_CONTEXT_WINDOW / context_budget.window) is a KNOWN window.
      // With no statusline/remembered/override window, the per-model window for st.knownModel is one too (never
      // written to st.knownWindow, so a model switch re-derives it); its autoCompactWindow is the acw fallback.
      const statusWindow = Number.isFinite(st.knownWindow) && st.knownWindow > 0 ? st.knownWindow : null;
      const overrideWindow = statusWindow === null && Number.isFinite(cfg.windowOverride) ? cfg.windowOverride : null;
      const rememberedWindow = statusWindow !== null ? statusWindow : overrideWindow;
      const pmWin = rememberedWindow === null ? perModelWindow(cfg, st.knownModel) : null;
      const pmWindow = pmWin && Number.isFinite(pmWin.window) ? pmWin.window : null;
      const knownWindow = rememberedWindow !== null ? rememberedWindow : pmWindow;
      const knownAcw = () => effectiveAcw(cfg, st.knownModel, acwOf(st, payload));
      // Inferred window + a known compaction point: tiers follow the ACW (as on the
      // known-window path, tiersForKnownWindow clamps acw to the window); only with
      // no ACW anywhere does the 200K-calibrated scaleTiers default apply.
      const inferredTiers = () => {
        const acw = knownAcw();
        return Number.isFinite(acw)
          ? tiersForKnownWindow(cfg, inferWindowTokens(st.observedMax), fleetSeat, acw)
          : scaleTiers(cfg, inferWindowTokens(st.observedMax));
      };
      if (knownWindow !== null) warnOnce(st, unreachableT2Warning(cfg, knownWindow));
      const effCfg = knownWindow !== null
        ? tiersForKnownWindow(cfg, knownWindow, fleetSeat, knownAcw())
        : inferredTiers();

      // Cheap path below T1: parse only every Nth call. Once T1 territory has
      // been seen, parse every call (a burst can overshoot fast).
      const mustParse = st.lastContext >= effCfg.t1 || st.calls % PARSE_EVERY_BELOW_T1 === 0 || st.calls === 1;
      if (mustParse) {
        const tokens = readContextTokens(tpath);
        if (tokens !== null) {
          st.lastContext = tokens;
          trackNote(st, seatStore);
          // Ratchet: observing N tokens proves the window is > N. Monotonic, so
          // auto-compaction (which lowers current context) cannot walk it back.
          st.observedMax = Math.max(Number.isFinite(st.observedMax) ? st.observedMax : 0, tokens);
          const liveCfg = knownWindow !== null
            ? tiersForKnownWindow(cfg, knownWindow, fleetSeat, knownAcw())
            : inferredTiers();
          resetBelowTiers(st, tokens, liveCfg);
          noteSoft(st, tokens, cfg);
          const inferredDecisionCfg = withHard(
            knownWindow !== null
              ? { ...liveCfg, handoffPath, storeSeat: seatStore, windowSource: overrideWindow !== null ? 'override' : pmWindow !== null ? 'per-model' : 'session-window', autocompactWindow: autocompactForT2(tokens, liveCfg.t2, payload, st.knownModel) }
              // Unknown window: no live file, nothing remembered, and observedMax < 200K (200K and
              // 1M are indistinguishable). A user-explicit T2 keeps today's directive behaviour.
              : { ...liveCfg, handoffPath, storeSeat: seatStore, windowUnknown: !cfg.explicitT2 && st.observedMax < BASE_WINDOW },
            tokens, cfg,
          );
          const d = onceFilter(st, cfg, holdFreshT2(st, budgetDecision(
            { contextTokens: tokens, calls: st.calls, lastT2Context: st.lastT2Context, lastT3Context: st.lastT3Context },
            inferredDecisionCfg,
          ), tokens, cfg.softTrigger, cfg, seatMember));
          const inferredExit = applyRemind(st, d, tokens, sid, stDir, cfg, effCfg, inferredDecisionCfg);
          if (inferredExit === 2) exitCode = 2; // unreachable: applyRemind never returns 2 since 2026-12 (prompt, do not block)
        }
      } else {
        trackNote(st, seatStore);
      }
    }
    try { advisePostCompact(st, sid, measuredLive, cfg, stDir); } catch { /* the size check never breaks the hook */ }
    if (cfg.liveWrite) {
      try { maybeWriteLive(live.base, sid, tpath, st, liveRaw); } catch { /* the writer never breaks the hook */ }
    }
    try { remindHandoffLanded(st, sid, stDir, seatStore, handoffPath); } catch { /* the reminder never breaks the hook */ }
    try {
      saveState(stateFile, st);
      // Keep a separate recovery record of actual fires, never infer one from a handoff.
      saveState(`${stateFile}.fires`, { landFire: st.landFire || {}, lastContext: st.lastContext });
    } finally { releaseLock(); }
  } catch (e) {
    releaseLock();
    try { process.stderr.write(`context-budget error (fail-open): ${e.message}\n`); } catch { /* ignore */ }
    exitCode = 0;
  }
  process.exit(exitCode);
})();
