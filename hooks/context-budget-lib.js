// context-budget-lib.js — signal + tier decision for the context-budget hook.
//
// WHY split: wrapper (context-budget.js) owns process IO (stdin, state file,
// stderr, exit codes); this lib is the testable core — matching the
// transcript-reader-lib convention.
//
// Signal: the last assistant `message.usage` row in the depth-0 transcript.
// context ≈ input + cache_read + cache_creation (RAW total, not cost-weighted:
// cache_read tokens are IN the model's context — cheap ≠ absent; panel
// adjudication in project/plans/_archive/2026/07/2026-07-14-context-budget-orchestrator-gate.md).
//
// Backward scan: start with a 64KB tail window and GROW (×4) until the last
// usage row is inside it, capped at 5MB. A single JSONL line (one big tool
// result) can exceed 64KB — assuming the tail contains the row silently
// miscalibrates (MiniMax panel finding). Cap hit ⇒ null, fail-open.

'use strict';

const fs = require('fs');

const START_WINDOW_BYTES = 64 * 1024;
const CAP_BYTES = 5 * 1024 * 1024;
// Re-reminder throttle is per TOKEN STEP, not per call (cfg.step, default 50k): once a tier
// has fired, it fires again only after context grew by >= step since that tier's last fire.
// step 0 = no throttle (remind on every call past the threshold).
const DEFAULT_STEP = 50_000;

// --- Context-window inference (v2.32.56) -------------------------------------
//
// (Tiers no longer scale UP with the window — see scaleTiers. The window is still
// inferred for the proportion shown in the message.)
// The default tiers (100k/150k) are 50%/75% of a 200K window. On a 1M-window
// model they fire from 15% onward and never stop — the hook reports an absolute
// token count that the reader then mistakes for "nearly full". Observed
// 2026-07-20: a 1M session sat at 216k (22%) while T2 fired every single turn.
//
// The harness gives us NO clean signal to key off:
//   - transcript `message.model` is "claude-opus-4-8" for BOTH the 200K and the
//     1M variant — the `[1m]` suffix is not recorded.
//   - no CLAUDE_* env var carries the model or the window size.
//
// So infer it from evidence we already collect: observing N context tokens
// PROVES the window is > N (usage can never exceed the window). Ratchet the
// observed maximum and snap to the smallest known window above it. Safe under
// auto-compaction — context drops, but the historical max stays a valid lower
// bound on the window.
//
// Cost: on a 1M session the very first crossing of 150k still fires once (no
// evidence yet). It self-corrects past 200k. One spurious fire, not dozens.
//
// Extension point: add tiers to KNOWN_WINDOWS as new windows ship. Snapping to
// the SMALLEST known window above the observation is deliberate — over-guessing
// the window (e.g. assuming 1M when it is really 500k) would push the tiers
// past the real ceiling and silence the hook entirely.
const KNOWN_WINDOWS = [200_000, 1_000_000];
const BASE_WINDOW = 200_000; // the window the default tiers were calibrated for
const T3_WINDOW_RATIO = 0.7;
const T3_POINT_RATIO = 0.95;

/** Smallest known context window strictly greater than the largest observation. */
function inferWindowTokens(observedMax, windows = KNOWN_WINDOWS) {
  if (!Number.isFinite(observedMax) || observedMax <= 0) return windows[0];
  for (const w of windows) if (observedMax < w) return w;
  return windows[windows.length - 1];
}

/** Window priority: a live statusline reading, then a configured (per-model) window, then inference. */
function resolveWindowTokens({ observedMax, configuredWindow, liveWindow } = {}) {
  if (Number.isFinite(liveWindow) && liveWindow > 0) return liveWindow;
  if (Number.isFinite(configuredWindow) && configuredWindow > 0) return configuredWindow;
  return inferWindowTokens(observedMax);
}

/**
 * Tiers for an INFERRED window. Defaults (t1=100k, t2=150k) are absolute and NEVER scale up:
 * cost is turns x context regardless of window size, so a 1M window must not push T2 to 750k.
 * This path only attaches `inferredWindow` so the message can state the proportion. Explicit
 * user config/env wins and is never touched.
 */
function scaleTiers(cfg, inferredWindow) {
  const ratio = inferredWindow / BASE_WINDOW;
  if (!Number.isFinite(ratio) || ratio <= 1) return cfg;
  return { ...cfg, inferredWindow };
}

/**
 * One line when a USER-set T2 can never be reached before Claude Code compacts: the window is at or below the 200K the
 * defaults were calibrated for and t2 sits past the compaction point (window - 33k buffer). Null otherwise
 * (default t2 scales down with the window, so only an explicit one can land there).
 */
function unreachableT2Warning(cfg, window) {
  // A config-file t2 no longer sets T2 for a known window (t2_ratio x compaction point does); only env t2 can be unreachable.
  if (!cfg || !cfg.envT2 || !(cfg.t2 > 0)) return null;
  if (!Number.isFinite(window) || window <= 0 || window > BASE_WINDOW) return null;
  const { AUTOCOMPACT_BUFFER_TOKENS } = require('../scripts/lib/compaction-handoff.js');
  const point = window - AUTOCOMPACT_BUFFER_TOKENS;
  if (cfg.t2 <= point) return null;
  const k = (n) => `${Math.round(n / 1000)}k`;
  return `context_budget t2 ${k(cfg.t2)} is past the compaction point ${k(point)} (window ${k(window)} - ${k(AUTOCOMPACT_BUFFER_TOKENS)} buffer), so T2 never fires before Claude Code compacts (lower t2 or remove it to scale with the window)`;
}

/**
 * Tiers for a window read EXACTLY from the statusline live file (not inferred). Always tags
 * `inferredWindow` so budgetDecision states the proportion and attributes it to the statusline.
 * Defaults never scale UP; a window smaller than the 200K the defaults were calibrated for
 * still scales them DOWN (so T2 can never sit above the real ceiling).
 */
function tiersForKnownWindow(cfg, window, seat, acw) {
  const ratio = Number.isFinite(window) && window > 0 ? Math.min(1, window / BASE_WINDOW) : 1;
  // T2 = effective compaction point x context_budget.t2_ratio (PM ruling 2026-11-29). Only that formula branch
  // is then capped, and only when the formula exceeds the compaction point (t2 > point - 33k) and the absolute
  // cap is positive. A model window at or below the 200k base keeps the absolute cap: t2 becomes
  // point - 33k - 17k (200k -> 150k, because 170k > 150k). A model window above 200k uses the ratio of the room
  // under the compaction point instead: round((point - 33k) * t2Ratio) (1M model, autoCompactWindow 200k -> 141950).
  // Uncapped cases stay on the formula (1M with none set -> 850k; 320k -> 270k and 350k -> 300000 take the fixed-margin branch below).
  // The compaction point is the seat's autoCompactWindow when one is set (never above the model window), else the
  // model window. Env AUTOPILOT_CONTEXT_BUDGET_T2 still wins; with no known window the configured t2 applies as before.
  const point = Number.isFinite(window) && window > 0
    ? (Number.isFinite(acw) && acw > 0 ? Math.min(acw, window) : window) : null;
  const perSeatPct = (typeof seat === 'string' && seat !== '' && cfg.t2PctBySeat && typeof cfg.t2PctBySeat === 'object')
    ? cfg.t2PctBySeat[String(seat).toLowerCase()] : undefined;
  const seatPctSet = Number.isFinite(perSeatPct) && perSeatPct > 0 && perSeatPct <= 100;
  const effectiveRatio = seatPctSet ? perSeatPct / 100 : cfg.t2Ratio;
  // A config-file t2 is superseded too (an absolute value was the bug: 177k on a 1M seat). No finite effectiveRatio
  // (foreman-guard's subagent check) keeps the absolute-t2 behaviour.
  const formulaT2 = !cfg.envT2 && point !== null && Number.isFinite(effectiveRatio);
  let t2 = formulaT2
    ? Math.round(point * effectiveRatio)
    : (cfg.explicitT2 ? cfg.t2 : Math.round(cfg.t2 * ratio));
  if (formulaT2) {
    const { AUTOCOMPACT_BUFFER_TOKENS } = require('../scripts/lib/compaction-handoff.js');
    const over = point - AUTOCOMPACT_BUFFER_TOKENS;
    const gap = Number.isFinite(cfg.gap) ? cfg.gap : 17_000;
    const cap = over - gap; // t2 + gap <= point - 33k (docs/guide/settings-reference.md)
    if (cap > 0 && t2 > cap) {
      // A 1M model whose auto-compact point is 200k would otherwise land at the 200k absolute (150k),
      // which that seat reaches at startup. Above the 200k base, take the ratio of the room under the point.
      // Only a point at or below the base keeps that ratio; a point above it (250k seat) takes the gap cap.
      t2 = Number.isFinite(window) && window > BASE_WINDOW && point <= BASE_WINDOW ? Math.round(over * effectiveRatio) : cap;
    } else if (!seatPctSet && cap > 0 && point > BASE_WINDOW && point < window) {
      // A seat whose autoCompactWindow is above the 200k base and below its model window keeps a fixed margin of
      // 33k + gap under that point, not the ratio (operator: 350k -> 300000, not 297500). A percentage set for this one seat wins over that margin.
      t2 = cap;
    }
  }
  let t1 = cfg.explicitT1 ? cfg.t1 : Math.round(cfg.t1 * ratio);
  if (formulaT2 && !cfg.explicitT1 && t1 >= t2) t1 = Math.round(t2 * 2 / 3); // keep T1 < T2 after the cap
  return {
    ...cfg,
    t1,
    t2,
    // T3 default: 70% of an exactly known window (budgetDecision ignores it unless it is above t2). On a window above
    // the 200K base the formula T2 can reach 85% of the compaction point, so T3 rides above it: at least 95% of that
    // point (1M seat without autoCompactWindow: T2 850k, T3 950k, instead of a dead 700k tier).
    // The formula T2 cap does not change this T3 branch. A 200k window keeps the absolute cap (T2 150k, above the 70% T3 of 140k, so T3 is ignored there).
    // A model window above 200k, when the cap binds, uses round((point - 33k) * t2Ratio) (1M + autoCompactWindow 200k: T2 141950), still under T3.
    t3: cfg.explicitT3 ? cfg.t3 : (Number.isFinite(window) && window > 0
      ? Math.max(Math.round(window * T3_WINDOW_RATIO),
        (window > BASE_WINDOW && point !== null && !cfg.envT2 && Number.isFinite(effectiveRatio)) ? Math.round(point * T3_POINT_RATIO) : 0)
      : 0),
    inferredWindow: window,
    compactionPoint: formulaT2 ? point : null,
  };
}

// Extract {tokens, timestamp} from one parsed transcript line, or null.
// `timestamp` is the row's own ISO string when present, else null — used by the
// v2.36.1 live-file comparison (contextTokens = max(transcript, live total) when the
// transcript row is OLDER than the live file's written_at).
function usageRowOf(line) {
  let obj;
  try { obj = JSON.parse(line); } catch { return null; }
  const u = obj && obj.message && obj.message.usage;
  if (!u || typeof u !== 'object') return null;
  const n = (v) => (Number.isFinite(v) ? v : 0);
  const sumOf = (x) => n(x.input_tokens) + n(x.cache_read_input_tokens) + n(x.cache_creation_input_tokens);
  // v2.36.6: a turn that ran the advisor tool carries `usage.iterations` and its top-level
  // cache_read_input_tokens is the SUM over every sub-request (message + advisor_message +
  // message), i.e. roughly double the real context (2026-09-06: 1,244,686 "tokens" on a
  // 1M window at 620k). The last `type: 'message'` iteration is the actual final request.
  let src = u;
  if (Array.isArray(u.iterations)) {
    for (let i = u.iterations.length - 1; i >= 0; i--) {
      const it = u.iterations[i];
      if (it && typeof it === 'object' && (it.type === undefined || it.type === 'message')) { src = it; break; }
    }
  }
  const total = sumOf(src);
  if (total <= 0) return null;
  return {
    tokens: total,
    timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : null,
    // The three components of `tokens` (live-file `current_usage` shape; W2f writer).
    parts: {
      input_tokens: n(src.input_tokens),
      cache_creation_input_tokens: n(src.cache_creation_input_tokens),
      cache_read_input_tokens: n(src.cache_read_input_tokens),
    },
  };
}

function isCompactBoundary(line) {
  if (!line.includes('compact_boundary')) return false;
  try {
    const o = JSON.parse(line);
    return !!o && o.type === 'system' && o.subtype === 'compact_boundary';
  } catch { return false; }
}

// Back-compat: tokens-only view of usageRowOf (pre-v2.36.1 callers/tests).
function usageOf(line) {
  const row = usageRowOf(line);
  return row ? row.tokens : null;
}

// Backward scan shared by readContextTokens and readContextUsage: grow a tail window
// (×4, capped) until the last usage row is found, or the cap is hit ⇒ null.
function scanLastUsageRow(tpath, opts = {}) {
  const capBytes = opts.capBytes || CAP_BYTES;
  try {
    const size = fs.statSync(tpath).size;
    let window = Math.min(opts.startBytes || START_WINDOW_BYTES, capBytes);
    for (;;) {
      const start = Math.max(0, size - window);
      const buf = Buffer.alloc(Math.min(window, size));
      const fd = fs.openSync(tpath, 'r');
      try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
      const raw = buf.toString('utf8');
      // Drop the first (possibly truncated) line unless we're at file start.
      const lines = raw.split('\n');
      const usable = start > 0 ? lines.slice(1) : lines;
      for (let i = usable.length - 1; i >= 0; i--) {
        const t = usable[i].trim();
        if (!t) continue;
        // v2.36.6: a compact_boundary reached before any usage row means every usage row
        // behind it describes the PRE-compaction context. Report "no signal" instead of
        // the stale (possibly window-sized) number (2026-09-06: T2 fired at 8% real usage).
        if (isCompactBoundary(t)) return null;
        const row = usageRowOf(t);
        if (row !== null) return row;
      }
      if (start === 0 || window >= capBytes) return null; // cap hit / whole file scanned
      window = Math.min(window * 4, capBytes);
    }
  } catch {
    return null;
  }
}

/**
 * Read the current context-token size from a transcript file.
 * Returns a positive number, or null (missing file / no usage row within cap /
 * any error) — callers treat null as "no signal", never as zero.
 */
function readContextTokens(tpath, opts = {}) {
  const row = scanLastUsageRow(tpath, opts);
  return row ? row.tokens : null;
}

/**
 * Read the current context-token size AND the timestamp of the transcript row it came
 * from. Returns {tokens, timestamp} (timestamp may be null if the row carried none), or
 * null under the same conditions as readContextTokens.
 */
function readContextUsage(tpath, opts = {}) {
  return scanLastUsageRow(tpath, opts);
}

// Step throttle: eligible when the tier never fired (lastCtx 0), step <= 0, context grew by
// >= step since its last fire, or context fell by >= step (compaction/clear = a new cycle).
function stepEligible(contextTokens, lastCtx, step) {
  if (!(step > 0) || !(lastCtx > 0)) return true;
  const delta = contextTokens - lastCtx;
  return delta >= step || delta <= -step;
}

// The fixed land checklist (T2 and T3). The model answers each item; the context-land-gate Stop hook
// then PROMPTS (never blocks) at most once per tier per session until a handoff file newer than the fire exists.
function landMessage(label, k, pct, threshold, handoffPath, seat) {
  // A session with a fleet seat has one canonical handoff, the seat store (scripts/handoff-note.js); the session file stays the fallback for no-seat sessions.
  const where = seat ? `；用 autopilot:handoff 以 scripts/handoff-note.js 交給席位 ${seat} 的 store（唯一正本），不要另寫 session 檔`
    : (handoffPath ? `；handoff 檔寫到 ${handoffPath}` : '');
  return `Context budget ${label}: context is ${k}k tokens${pct} (threshold ${Math.round(threshold / 1000)}k). 先落地再繼續，逐項回答：\n` +
    '1. 本 session 有沒有還沒寫回 repo 的東西：文件、skill、SOP、討論結論、發現、知識、plan、決策紀錄、memory？\n' +
    '2. 有的話寫去哪：照 references/knowledge-routing.md 的去向表（先跑 scripts/resolve-knowledge-routing.sh 取本專案的實際路徑），用 learn / distill 落地。\n' +
    `3. 然後執行 /handoff（autopilot:handoff skill）${where}。\n` +
    '這是提示，不會擋你；同門檻每個 session 只提示這一次。交接寫完就結束這一輪，清對話會自動送。清完對話先收在途單，再補單。';
}

// Store seat name = member part of the fleet address (e.g. `pm--claude`); null when the session has no fleet seat.
// The current seat's member name (last address segment, `@` suffix stripped), or '' when unknown. Identity-cached whoami.
function ownerMember() {
  const { ownerAddress } = require('../scripts/lib/fleet-task.js');
  const addr = ownerAddress();
  return addr ? String(addr).split('/').pop().replace(/@.*$/, '') : '';
}

function storeSeat() {
  const member = ownerMember();
  if (!member) return null;
  return require('../scripts/lib/handoff-store.js').validSeat(member) ? member : null;
}

// Skills whose outputs must be named in the handoff `landing` field before Stop (context-land-gate).
const LANDING_SKILLS = new Set(['learn', 'distill', 'handoff', 'dev-flow']);
function noteSkillLanding(st, payload) {
  if (!st || !payload || payload.tool_name !== 'Skill') return false;
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const raw = typeof input.skill === 'string' ? input.skill : '';
  const short = raw.split(':').pop();
  if (!LANDING_SKILLS.has(short)) return false;
  if (!Array.isArray(st.skillLanding)) st.skillLanding = [];
  if (!st.skillLanding.includes(short)) st.skillLanding.push(short);
  return true;
}

// --- land gate shared helpers (context-budget.js writes the fire, context-land-gate.js reads it) ---
function sessionIdOf(payload) {
  const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
  const raw = (payload && typeof payload.session_id === 'string' && payload.session_id)
    || process.env.CLAUDE_CODE_SESSION_ID
    || process.env.CLAUDE_SESSION_ID
    || process.cwd();
  return sanitizeSessionId(raw);
}

function stateDirOf(liveBase) {
  return process.env.AUTOPILOT_CONTEXT_BUDGET_DIR || require('path').join(liveBase, 'context-budget');
}

// Post-compact measurement history (Fleet-Task 01MAYTB7W5ZSGPVS2T8K2JFXVD): the state file keeps only
// the LATEST measurement (st.postCompactTokens / st.postCompactSeen), so the series across compactions
// is recoverable only from an append-only JSONL beside it — one row per successful measurement, never
// overwritten and never deduplicated (two measurements landing on the same size are two rows).
function postCompactHistoryFile(stateDir, sid) {
  return require('path').join(stateDir, `${sid}.history.jsonl`);
}

// Append one {ts, gen, tokens} row to the history file (mkdir -p stateDir first). Any write failure
// returns false and never throws: the history is a measurement record, and the hook around it is
// advisory — it must not break on this.
function appendPostCompactHistory(stateDir, sid, entry) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.appendFileSync(postCompactHistoryFile(stateDir, sid), `${JSON.stringify(entry)}\n`);
    return true;
  } catch { return false; }
}

// The per-session handoff file the land checklist names: the same path the post-compaction restore reads
// (scripts/lib/compaction-handoff.js modelNotePath; one implementation, lazily loaded to keep hooks light).
function sessionHandoffPath(sid) {
  return require('../scripts/lib/compaction-handoff.js').modelNotePath(sid, {});
}

/**
 * Pure tier decision. state: {contextTokens, calls, lastT2Context};
 * cfg: {t2, t3, step}. Returns {tier: null|'t2'|'t3', message: string|null}.
 * There is no T1 reminder; cfg.t1 only sets when the hook starts parsing the transcript on every call. Each tier throttles on the context size at its own last fire.
 */
function budgetDecision(state, cfg) {
  const { contextTokens, lastT2Context = 0 } = state;
  const step = Number.isFinite(cfg.step) ? cfg.step : DEFAULT_STEP;
  const k = Math.round(contextTokens / 1000);
  // Always state the PROPORTION, not just the absolute count. An absolute "216k"
  // reads as "nearly full" on a 200K window and as "barely started" on 1M; the
  // hook's own reader cannot disambiguate without this. (2026-07-20 finding.)
  const win = Number.isFinite(cfg.inferredWindow) ? cfg.inferredWindow : null;
  // v2.36.1: when the window came from the statusline live file (exact, not inferred),
  // say so — "inferred from observed usage" would be a false claim about a real number.
  const windowClause = cfg.windowSource === 'statusline'
    ? '(statusline)'
    : cfg.windowSource === 'override'
      ? '(window set by AUTOPILOT_CONTEXT_WINDOW / context_budget.window)'
    : cfg.windowSource === 'session-window'
      ? '(this session\'s window, read from the statusline earlier)'
      : cfg.windowSource === 'per-model'
        ? '(window set by context_budget.per_model)'
        : 'inferred from observed usage';
  // The percentage uses the same window the T2 threshold came from: the auto-compact window when it is below the model's.
  // T3 has its own, model-window threshold and keeps the model window.
  const isT3 = cfg.t3 > 0 && cfg.t3 > (cfg.t2 || 0) && cfg.seat !== 'resident' && contextTokens >= cfg.t3;
  const point = win && !isT3 && Number.isFinite(cfg.compactionPoint) && cfg.compactionPoint < win && contextTokens >= (cfg.t2 || Infinity)
    ? cfg.compactionPoint : null;
  const pct = !win ? '' : point
    ? ` = ${Math.round((contextTokens / point) * 100)}% of the ~${Math.round(point / 1000)}k auto-compact window (${Math.round((contextTokens / win) * 100)}% of model window ~${Math.round(win / 1000)}k ${windowClause})`
    : ` = ${Math.round((contextTokens / win) * 100)}% of the ~${Math.round(win / 1000)}k window ${windowClause}`;
  // T3 outranks T2. Only above t2 (a default 70% of a 200K window sits below t2: then T2 is the last tier).
  // Resident seats and an unknown window never get it by default (cfg.t3 is 0 there).
  if (cfg.t3 > 0 && cfg.t3 > (cfg.t2 || 0) && cfg.seat !== 'resident' && contextTokens >= cfg.t3) {
    if (!stepEligible(contextTokens, state.lastT3Context || 0, step)) return { tier: null, message: null };
    return { tier: 't3', land: true, message: landMessage('T3', k, pct, cfg.t3, cfg.handoffPath, cfg.storeSeat) };
  }
  if (cfg.t2 > 0 && contextTokens >= cfg.t2) {
    // lastT2Context 0 = never fired ⇒ always eligible (first crossing must not be throttled)
    if (!stepEligible(contextTokens, lastT2Context, step)) return { tier: null, message: null };
    // Window genuinely unknown (no live file, no remembered window, observedMax < 200K):
    // 200K and 1M are indistinguishable, so a directive STOP would be a guess. Degrade to an
    // advisory — tier 't2' keeps the T2 throttle/counter, `advisory` tells the hook to deliver
    // it exit 0 with additionalContext.
    const resident = cfg.seat === 'resident';
    const residentClose = 'Update the state file and confirm that after compaction only the state file path and unfinished items remain.';
    // Resident seats cannot change thread: they keep the state-file wording. Every other seat gets the
    // fixed land checklist (landMessage): the old "keep working, handoff as a backup" wording was ignored.
    const keepWorking = `Keep working. Claude Code auto-compacts at the window. ${residentClose}`;
    const keepWorkingAdvisory = 'Keep working. Claude Code auto-compacts at the window; write a handoff file as a BACKUP (not as a stopping point) and continue the task.';
    if (cfg.windowUnknown === true) {
      return {
        tier: 't2',
        advisory: true,
        message: resident
          ? `Context budget T2 (advisory): context is ${k}k tokens; the context window is unknown ` +
            '(no statusline live file, so 200K and 1M cannot be told apart). ' +
            keepWorking
          : `Context budget T2 (advisory): context is ${k}k tokens; the context window is unknown ` +
            '(no statusline live file, so 200K and 1M cannot be told apart). ' +
            'If this is a 200K window, the handoff file is the backup; ' +
            'on a 1M window this is early and no action is needed. ' +
            keepWorkingAdvisory,
      };
    }
    return {
      tier: 't2',
      land: !resident,
      message: resident
        ? `Context budget T2: context is ${k}k tokens${pct} (threshold ${Math.round(cfg.t2 / 1000)}k). ${keepWorking}`
        : landMessage('T2', k, pct, cfg.t2, cfg.handoffPath, cfg.storeSeat),
    };
  }
  return { tier: null, message: null };
}

// Short advisory lock for the per-session state file (shared by context-budget.js and the
// state-checkpoint.js PostCompact arm). Returns a release function, or null when the lock could
// not be taken inside ~1s: the hooks are advisory, so callers continue unlocked (fail open).
function lockStateFile(file) {
  try {
    const store = require('../scripts/lib/jsonl-store.js');
    const lockFile = `${file}.lock`;
    store.acquireLock({ storeDir: require('path').dirname(file), lockFile, name: 'context-budget-state', timeoutMs: 1000 });
    return () => store.releaseLock(lockFile);
  } catch { return null; }
}

// Handoff call-count delta (Fleet-Task 01MAYTB7W5ZSGPVS2T8K2JFXVD). Count source: st.calls in the
// context-budget state — incremented by 1 on EVERY context-budget hook call (hooks/context-budget.js
// main, `st.calls += 1`). trackNote calls this when it sees a NEW handoff note; the delta since the
// previous note sighting is the hook calls spent between the two notes. The FIRST sighting only sets
// the baseline (handoffCallBase) and records nothing. Pure state mutation, no IO.
function recordHandoffCallCount(st, now) {
  if (!st || typeof st !== 'object') return null;
  const calls = Number.isFinite(st.calls) ? st.calls : 0;
  if (!Number.isFinite(st.handoffCallBase)) {
    st.handoffCallBase = calls; // first sighting: baseline only, no row
    return null;
  }
  const ts = typeof now === 'string' && now
    ? now
    : Number.isFinite(now) ? new Date(now).toISOString() : new Date().toISOString();
  const row = { ts, calls: Math.max(0, calls - st.handoffCallBase), totalCalls: calls };
  if (!Array.isArray(st.handoffCallHistory)) st.handoffCallHistory = [];
  st.handoffCallHistory.push(row);
  st.lastHandoffCalls = row.calls;
  st.handoffCallBase = calls;
  return row;
}

// Track the seat's newest handoff-with-note and the context size when this session first saw it.
// The note already there at the first call is only a baseline (ctx null) and is never reused.
function trackNote(st, seat, env) {
  if (!st || !seat) return;
  let name = null;
  try {
    const store = require('../scripts/lib/handoff-store.js');
    const dir = store.resolveDir(seat, undefined, env);
    name = store.readPointer(dir, 'LATEST_WITH_NOTE');
  } catch { /* no store read: nothing to track */ }
  if (!st.noteSeen) { st.noteSeen = { file: name || null, ctx: null }; return; }
  if (name && name !== st.noteSeen.file) {
    st.noteSeen = { file: name, ctx: st.lastContext > 0 ? st.lastContext : null };
    // A NEW note: record the hook-call delta since the previous sighting (the first sighting only
    // sets the baseline inside recordHandoffCallCount). The noteSeen baseline above and the
    // same-name path below never reach here, so they never record.
    recordHandoffCallCount(st);
    return;
  }
  if (typeof st.noteSeen.ctx === 'number' && st.lastContext > 0 && st.lastContext < st.noteSeen.ctx) {
    st.noteSeen.ctx = null; // compaction / clear: the recorded context no longer describes this note
  }
}

// Does this gate's handoff cover a fire at fireAt? A note at/after the fire covers it directly.
// A note written BEFORE the fire (handoff, then the next PostToolUse fires) covers it only when this
// session saw it appear and the context has grown no more than the reuse limit since.
function noteCovers(st, gate, fireAt, env) {
  if (!gate || !gate.valid) return false;
  const ts = Date.parse(gate.ts);
  if (Number.isFinite(ts) && ts >= fireAt) return true;
  const raw = env ? env.AUTOPILOT_HANDOFF_REUSE_TOKENS : process.env.AUTOPILOT_HANDOFF_REUSE_TOKENS;
  const limit = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : 30000;
  if (!(limit > 0) || !st || !st.noteSeen) return false;
  if (st.noteSeen.file !== gate.file) return false;
  if (typeof st.noteSeen.ctx !== 'number') return false;
  const delta = st.lastContext - st.noteSeen.ctx;
  return delta >= 0 && delta <= limit;
}

// A new compaction cycle starts when the context is compacted: the prompt counters of the finished cycle
// (Stop gate `tierPrompted`, the machine-handoff attempt record, the land fires) are dropped so the seat is
// asked for a handoff again on its next climb. Only prompt state is touched (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6).
function resetPromptCycle(st) {
  if (!st || typeof st !== 'object') return false;
  let changed = false;
  for (const k of ['tierPrompted', 'machineHandoff', 'landFire']) {
    if (Object.prototype.hasOwnProperty.call(st, k)) { delete st[k]; changed = true; }
  }
  return changed;
}

// The context size at which Claude Code really auto-compacted this session (st.observedCompactAt, recorded by
// state-checkpoint on a PreCompact whose trigger is `auto`; a manual /compact never writes it). When it lies
// clearly below the configured compaction point, the tiers are derived from the observed point instead, so the
// reminder lands before the compaction that actually happens. No observation (or one within 5% of / above the
// configured point) returns `acw` untouched.
// Floor: the lowest compaction point Claude Code accepts (autoCompactWindow >= MIN_WINDOW) minus its buffer. A lower
// reading cannot be a real auto compaction (a transcript misread), so it is ignored, not trusted.
const OBSERVED_COMPACT_FLOOR = require('../scripts/lib/autocompact-window.js').MIN_WINDOW - require('../scripts/lib/autocompact-window.js').AUTOCOMPACT_BUFFER;
function observedAcw(st, acw, window) {
  const obs = st && Number.isFinite(st.observedCompactAt) ? st.observedCompactAt : null;
  if (obs === null || obs < OBSERVED_COMPACT_FLOOR) return acw;
  const { AUTOCOMPACT_BUFFER } = require('../scripts/lib/autocompact-window.js');
  const observedPoint = obs + AUTOCOMPACT_BUFFER;
  const configured = Number.isFinite(acw) && acw > 0 ? acw : (Number.isFinite(window) && window > 0 ? window : null);
  if (configured === null) return acw;
  return observedPoint < configured * 0.95 ? observedPoint : acw;
}

module.exports = {
  OBSERVED_COMPACT_FLOOR,
  resetPromptCycle,
  observedAcw,
  lockStateFile,
  readContextTokens,
  readContextUsage,
  budgetDecision,
  landMessage,
  storeSeat,
  ownerMember,
  sessionIdOf,
  stateDirOf,
  postCompactHistoryFile,
  appendPostCompactHistory,
  recordHandoffCallCount,
  sessionHandoffPath,
  noteSkillLanding,
  trackNote,
  noteCovers,
  T3_WINDOW_RATIO,
  usageOf,
  inferWindowTokens,
  resolveWindowTokens,
  scaleTiers,
  tiersForKnownWindow,
  unreachableT2Warning,
  START_WINDOW_BYTES,
  CAP_BYTES,
  DEFAULT_STEP,
  KNOWN_WINDOWS,
  BASE_WINDOW,
};
