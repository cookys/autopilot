#!/usr/bin/env node
/**
 * cost-tracker — Stop + SubagentStop (default-on since v2.35.15; opt-in before)
 * Logs per-session token usage + estimated cost to $AUTOPILOT_COSTS_FILE, else <XDG_STATE_HOME or ~/.local/state>/autopilot/costs/<profile>.jsonl (profile = `default` without
 * CLAUDE_CONFIG_DIR, else `p-` + 12 hex of sha256 of the config dir; outside the config dir, dir mode 0700). The legacy
 * <config dir>/metrics/costs.jsonl is no longer written; readers still merge it when cost-ledgers.list registered it.
 * Opt-out: set the env var AUTOPILOT_COST_TRACKER=false (settings.json `env` block works; there is no
 * `autopilot.costTracker` setting).
 *
 * The Stop hook fires once per assistant turn, but the 2.1.186 Stop payload has
 * NO usage field — so usage is summed from the transcript (`transcript_path` in
 * the payload). Because the transcript is cumulative and Stop fires per turn, a
 * per-session cursor (<CLAUDE_CONFIG_DIR or ~/.claude>/metrics/.cursors/<session>.json) tracks the
 * consumed byte offset, dedup keys and session totals: only new bytes are read, only NEW turns appended.
 * Summing every row in costs.jsonl then yields the true session cost with no
 * double-count. See cost-tracker-lib.js for the aggregation. One API response spans several
 * transcript lines, so turns are deduped by (message.id, requestId) first (a pre-dedup cursor
 * larger than the deduped count re-baselines: a one-time minor undercount, never a double-count).
 *
 * Subagents: their turns are NOT in the main transcript; Claude Code writes them to
 * <transcript minus .jsonl>/subagents/agent-<id>.jsonl. Each Stop also reads those files (turn count in cursor.agents,
 * read position in cursor.agent_files: an unchanged file is skipped, a grown one is read from its offset) and appends rows with `sidechain:true` + `agent_id`; every row (main or sidechain) carries `account`
 * (scripts/lib/account-alias.js hash, never the email or uuid); rows written before it have none. scripts/cost-digest.js reads the flag (--by agent).
 * Also wired to SubagentStop: the payload's `transcript_path` is the mainline transcript (a path under `subagents/` is remapped to the
 * mainline it belongs to; no mainline → nothing is written), the same `subagents/` dir is booked with the same cursor and row fields
 * (sidechain, agent_id, seat, task), and the main transcript is left for the next Stop — so is the cache-read warning and its `cache_read_warned` threshold.
 *
 * Two Stops of one session running at once: the first holds <cursor>.lock from the cursor read to the last write, the
 * other never waits: it leaves a marker with its transcript path (<cursor>.again.<hash>) and exits, and the holder scans
 * that transcript for it (runExclusive in the lib).
 *
 * Fail-open: any error → exit 0, write nothing (a metrics hook must never block).
 */

'use strict';

const fs = require('fs');
const { configPath, metricsDirOf, costsFileOf, costsFilesOf, registerLedger } = require('../scripts/lib/config-path.js');
const { claudeAccount } = require('../scripts/lib/account-alias.js');
const { fromEnv: attributionFromEnv, memberFor, seatTaskFor } = require('../scripts/lib/event-attribution.js');
const path = require('path');
// default-on since v2.35.15 (was opt-in); opt out with AUTOPILOT_COST_TRACKER=false.

const { readAgentTree, getRate, hasPriceRow, readLines, scanSince, seal, intact, CURSOR_VERSION, runExclusive } = require('./cost-tracker-lib');
const { resolveTranscriptPath } = require('./transcript-reader-lib');

// R8: one 1 s budget for every fleet call of this Stop hook (whoami + seat task list); a spent budget gives null (fail-open).
const FLEET_BUDGET_END = Date.now() + 1000;
const budgetMs = (capMs) => Math.min(capMs, FLEET_BUDGET_END - Date.now());

// Seat address of this session. The whoami answer is cached per session under the private runtime dir so a Stop hook
// does not spawn `fleet` every turn; any failure gives null (fail-open).
function cacheFileIn(name) {
  try {
    const { userRuntimeBase, ensurePrivateDir } = require('../scripts/lib/runtime-paths.js');
    const base = userRuntimeBase(process.env);
    const ensured = base.startsWith('/tmp/') ? { ok: false } : ensurePrivateDir(base);
    if (ensured.ok) return path.join(ensured.path, name);
  } catch (_) { /* fall through to the metrics dir */ }
  // No private runtime dir (a headless / infra seat has no XDG_RUNTIME_DIR, so the base is the shared /tmp): cache next to
  // the cursors in the account's own metrics dir, else every Stop would spawn `fleet` again.
  try {
    const dir = path.join(metricsDirOf(), '.cursors');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, name);
  } catch (_) { return null; }
}

// The seat's own open task (no rail env at top level), cached 120 s per session; null when unknown.
function resolveSeatTask(session, member) {
  try {
    return seatTaskFor({
      member,
      sessionId: session,
      cacheFile: cacheFileIn('cost-tracker-task-cache.json'),
      list: () => {
        // 歸屬用的自己的單是計數提示，30 秒內的舊清單可接受（另有 120 秒 session 快取）。共用短 TTL 單飛快取。
        const ms = budgetMs(2500);
        if (!(ms > 0)) return null;
        const r = require('../scripts/lib/fleet-read-cache.js').cachedFleetRead(['tasks', '--mine', '--json', '--max-age', '30'], { bin: require('../scripts/lib/fleet-task.js').bin(), timeoutMs: ms, scope: session, cut: true });
        return r.ok ? JSON.parse(r.stdout) : null;
      },
    });
  } catch (_) { return null; }
}

function resolveMember(session) {
  try {
    const cacheFile = cacheFileIn('cost-tracker-member-cache.json');
    return memberFor({
      env: process.env,
      sessionId: session,
      cacheFile,
      whoami: (sid) => {
        const ms = budgetMs(1500);
        if (!(ms > 0)) return null;
        const r = require('../scripts/lib/fleet-task.js').whoamiSession(sid, { timeoutMs: ms });
        return r.ok ? r.address : null;
      },
    });
  } catch (_) { return null; }
}

function sanitizeSession(s) {
  return String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_') || 'unknown';
}

// <main minus .jsonl>/subagents/agent-<id>.jsonl → <main>.jsonl; null when the path is not a subagent file.
function mainTranscriptOf(p) {
  const subDir = path.dirname(p);
  if (path.basename(subDir) !== 'subagents') return null;
  return path.dirname(subDir) + '.jsonl';
}

// Real window fill, read the way context-budget reads it: the statusline live file
// (<live-dir>/context/<sid>.json), fresh <=120s and schema-valid, else null (unknown).
// Never throws.
function readContextNow(sid) {
  try {
    const { resolveLiveDir, sanitizeSessionId, readLive } = require('../scripts/lib/live-state-dir.js');
    const live = readLive(resolveLiveDir().base, sanitizeSessionId(sid), { kind: 'main' });
    const cw = live && live.context_window;
    if (!cw) return null;
    const window = Number(cw.context_window_size);
    const tokens = Number(cw.total_input_tokens);
    if (!(window > 0) || !Number.isFinite(tokens)) return null;
    const pct = Number.isFinite(Number(cw.used_percentage))
      ? Math.round(Number(cw.used_percentage)) : Math.round((tokens / window) * 100);
    return { pct, tokens, window };
  } catch { return null; }
}

// One pass: append a row for every turn past the cursor. Runs under the cursor lock; leaves by returning, never by
// process.exit, which would keep the lock.
function logNewTurns({ input, session, tpath, cursorFile, costsFile, subagentOnly = false }) {
  let cursor = {};
  let cursorExists = true;
  let corrupt = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) corrupt = true;
    else cursor = parsed;
  } catch (e) {
    if (e.code === 'ENOENT') cursorExists = false;
    else corrupt = true;
  }

  // Session totals for the cache-read report live in the cursor. The ledger is read only to rebuild them (legacy or
  // stale cursor) and, for a corrupt cursor, to recover what was already logged so nothing is logged twice.
  const emptyTotals = () => ({ cacheRead: 0, calls: 0, readUsd: 0, totalUsd: 0, priced: true });
  const validTotals = cursor.totals && typeof cursor.totals === 'object' &&
    !Array.isArray(cursor.totals) && cursor.totals_stamp === cursor.ts &&
    ['cacheRead', 'calls', 'readUsd', 'totalUsd'].every((k) => Number.isFinite(cursor.totals[k])) &&
    typeof cursor.totals.priced === 'boolean';
  const totals = validTotals ? { ...cursor.totals } : emptyTotals();
  // Everything that can throw on a malformed row runs before the first mutation: a row counts whole or not at all.
  const addRowToTotals = (r) => {
    const cr = Number(r.cache_read_tokens) || 0;
    const calls = Number(r.turns) || 0;
    const usd = Number(r.cost_usd) || 0;
    const rate = hasPriceRow(r.model) ? getRate(r.model).cacheRead : null;
    totals.cacheRead += cr;
    totals.calls += calls;
    totals.totalUsd += usd;
    if (rate === null) totals.priced = false;
    else totals.readUsd += cr * rate / 1_000_000;
    return calls;
  };
  if (cursorExists && !validTotals) {
    if (corrupt) cursor = { turns: 0, agents: {} };
    for (const ledger of costsFilesOf()) try {
      readLines(ledger, (line) => {
        try {
          const r = JSON.parse(line);
          if (!r || r.session !== session) return;
          const agent = r.agent_id ? String(r.agent_id) : null;
          const count = addRowToTotals(r);
          if (!corrupt) return;
          if (agent) cursor.agents[agent] = (cursor.agents[agent] || 0) + count;
          else cursor.turns += count;
        } catch { /* a bad ledger row is skipped; it must not stop this or any later Stop from logging */ }
      });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }

  // Incremental read: only bytes past main.offset, valid only while main still describes the same file and the same
  // cursor state (an older plugin version moves turns/ts but preserves main). Otherwise full scan + the count rule.
  // No batching: every Stop appends its own rows. Cursor first, then ledger (a crash between loses, never doubles).
  // SubagentStop does not scan the main transcript: its job is the `subagents/` dir below, and the main turns are
  // the next Stop's to book. cursor.turns / cursor.main carry over untouched (the cursor write re-stamps the
  // carried position, so the next Stop still resumes incrementally).
  let totalTurns = 0;
  let deltas = [];
  let mainScan = null;
  if (!subagentOnly) {
    let scan;
    try {
      const main = intact(cursor.main);
      const usable = main && main.path === tpath && main.stamp === cursor.ts ? main : null;
      scan = scanSince(tpath, usable, Number(cursor.turns) || 0);
    } catch { return; }
    mainScan = scan;
    ({ totalTurns, deltas } = scan);
    if (totalTurns === 0) return;
  }

  // KNOWN, ACCEPTED (one-time): cursors written before dedup-by-(message.id, requestId) count RAW transcript
  // lines, while `cursor.turns` is now compared against deduped turns. A session in progress at upgrade time
  // therefore skips a stretch of rows once (under-count, never double-count). Deliberately not migrated.
  // Cursor writes are tmp+rename and PRESERVE unrelated fields (cache_read_warned lives
  // here too; the plain overwrite reset it every turn — review round 1, gpt-5.6-sol).
  const writeCursor = (patch) => {
    cursor = { ...cursor, ...patch };
    const tmp = `${cursorFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(cursor), { mode: 0o600 });
    fs.renameSync(tmp, cursorFile);
  };

  // Always advance the cursor (covers the no-new-turns and shrink/re-baseline
  // cases) so a stuck cursor never re-logs. The cursor read→write + costs.jsonl
  // append run under the cursor lock taken above. Per-session cursor files mean
  // different sessions never contend.
  const ts = new Date().toISOString();

  // Subagent turns live in SEPARATE files (<transcript minus .jsonl>/subagents/agent-<id>.jsonl) —
  // the main transcript has no sidechain lines, so without this their spend never reached the
  // ledger. Each file gets its own cursor entry (cursor.agents[agentId] = turns already logged);
  // the rows carry `sidechain:true` + `agent_id`. Fail-soft per file.
  const agentCursor = (cursor.agents && typeof cursor.agents === 'object') ? { ...cursor.agents } : {};
  // agent_files[agentId] = {size, mtimeMs} seen last Stop plus the scanSince position: an unchanged file (same
  // inode, size and mtime, intact position of this version) is skipped, a grown one is read from its offset. Old cursors lack the field or the position → that file is read whole once.
  const fileCursor = (cursor.agent_files && typeof cursor.agent_files === 'object') ? { ...cursor.agent_files } : {};
  const subDeltas = [];
  try {
    const subDir = path.join(tpath.replace(/\.jsonl$/, ''), 'subagents');
    for (const name of fs.readdirSync(subDir)) {
      const m = /^agent-(.+)\.jsonl$/.exec(name);
      if (!m) continue;
      try {
        const aPath = path.join(subDir, name);
        const st = fs.statSync(aPath);
        const seen = intact(fileCursor[m[1]]);
        if (seen && seen.v === CURSOR_VERSION && seen.ino === st.ino && seen.size === st.size && seen.mtimeMs === st.mtimeMs && m[1] in agentCursor) continue;
        const agg = scanSince(aPath, seen, Number(agentCursor[m[1]]) || 0);
        agentCursor[m[1]] = agg.totalTurns;
        fileCursor[m[1]] = seal(agg.cursor);
        // Agent tree (parent link / depth / type) from the sidecar agent-<id>.meta.json; read only for files
        // that were actually parsed. Missing or malformed sidecar → no extra fields (rows as before).
        const tree = readAgentTree(path.join(subDir, `agent-${m[1]}.meta.json`));
        for (const d of agg.deltas) subDeltas.push({ ...d, ...tree, agentId: m[1] });
      } catch { /* one unreadable subagent file never blocks the rest */ }
    }
  } catch { /* no subagents dir → nothing to add */ }

  let rows = '';
  if (deltas.length || subDeltas.length) {
    const cwd = input.cwd || process.cwd();
    // account: the hash alias scripts/lib/account-alias.js gives this session's runner (never the email or the uuid).
    const account = claudeAccount();
    // run_id / fleet_task / pool / commit / lane: what the dispatch rails exported to this child (null at top level).
    const attr = attributionFromEnv(process.env);
    // member: the fleet seat address that spent this (env, else cached `fleet whoami --session`); null when unresolved, never guessed.
    attr.member = resolveMember(session);
    // fleet_task: the rail's env wins; a top-level seat session falls back to the seat's own open task.
    if (!attr.fleet_task) attr.fleet_task = resolveSeatTask(session, attr.member);
    const records = [...deltas, ...subDeltas].map((d) => ({
      ts,
      session,
      account,
      model: d.model,
      ...(d.agentId ? { sidechain: true, agent_id: d.agentId } : {}),
      ...(d.agentId && d.parentAgentId ? { parent_agent_id: d.parentAgentId } : {}),
      ...(d.agentId && d.depth ? { depth: d.depth } : {}),
      ...(d.agentId && d.agentType ? { agent_type: d.agentType } : {}),
      input_tokens: d.input,
      output_tokens: d.output,
      cache_read_tokens: d.cacheRead,
      cache_write_tokens: d.cacheWrite,
      turns: d.turns,
      cost_usd: d.cost_usd,
      cwd,
      ...attr,
    }));
    for (const record of records) addRowToTotals(record);
    rows = records.map((record) => JSON.stringify(record)).join('\n') + '\n';
    fs.mkdirSync(path.dirname(costsFile), { recursive: true, mode: 0o700 });
  }

  if (subagentOnly) {
    // The main was not scanned: carry its intact position forward (re-stamped); a cursor without one (the first
    // event was a SubagentStop) simply has none yet — the next Stop scans the main whole and baselines.
    const carried = intact(cursor.main);
    writeCursor({
      ts, agents: agentCursor, agent_files: fileCursor,
      ...(carried ? { main: seal({ ...carried, stamp: ts }) } : {}),
      totals, totals_stamp: ts,
    });
  } else {
    writeCursor({
      turns: totalTurns, ts, agents: agentCursor, agent_files: fileCursor,
      main: seal({ path: tpath, ...mainScan.cursor, stamp: ts }),
      totals, totals_stamp: ts,
    });
  }
  if (!rows) return; // nothing new since last Stop
  fs.appendFileSync(costsFile, rows);
  // SubagentStop books and leaves: no cache-read warning, and cache_read_warned stays with the next Stop's judgment.
  if (subagentOnly) return;
  // Cumulative cache-read report (v2.35.15, <host> digest #6): the money is in cache_read
  // on long-lived sessions, and nobody saw it accumulate. Sum THIS session's rows and
  // print one stderr line the first time the total crosses the threshold and at each
  // doubling after. Threshold: ~/.autopilot/config.json cost_tracker.cache_read_warn_tokens
  // or AUTOPILOT_COST_TRACKER_CACHE_READ_WARN (default 50M tokens). Fail-open.
  try {
    let threshold = 50000000;
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
      const t = cfg && cfg.cost_tracker && Number(cfg.cost_tracker.cache_read_warn_tokens);
      if (Number.isFinite(t) && t > 0) threshold = t;
    } catch { /* default */ }
    const envT = Number(process.env.AUTOPILOT_COST_TRACKER_CACHE_READ_WARN);
    if (Number.isFinite(envT) && envT > 0) threshold = envT;
    // What this counts: the SUM of cache_read_tokens over every call of this session
    // (calls x window) — a spend figure, NOT how full the window is. Alongside it we gather
    // the call count and its dollar share, so the message can say so.
    const { cacheRead, calls, readUsd, totalUsd, priced } = totals;
    const warned = Number(cursor.cache_read_warned) || 0;
    let next = warned ? warned * 2 : threshold;
    if (cacheRead >= next) {
      while (cacheRead >= next * 2) next *= 2;
      const fmt = (n) => n.toLocaleString('en-US');
      const spend = priced && totalUsd > 0
        ? `~$${readUsd.toFixed(2)} ≈ ${Math.round((readUsd / totalUsd) * 100)}% of this session's spend, at ledger rates`
        : 'cost unknown (a model in this session has no price row)';
      const ctx = readContextNow(input.session_id || session);
      const ctxText = ctx
        ? `context now ${ctx.pct}% (${fmt(ctx.tokens)} of ${fmt(ctx.window)} tokens)`
        : 'context % unknown (no fresh statusline live file)';
      // Keep-working backup ONLY when the real window fill is at/above the threshold.
      // Below it the window is healthy and the money is calls x window (so split the work or
      // push mechanical work to cheaper hands); with no fresh live file there is no % to act on,
      // so the window itself is not judged.
      let clearPct = 50;
      try {
        const cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
        const c = cfg && cfg.cost_tracker && Number(cfg.cost_tracker.context_clear_pct);
        if (Number.isFinite(c) && c > 0) clearPct = c;
      } catch { /* default */ }
      const envC = Number(process.env.AUTOPILOT_COST_TRACKER_CLEAR_PCT);
      if (Number.isFinite(envC) && envC > 0) clearPct = envC;
      let advice;
      if (ctx && ctx.pct >= clearPct) {
        advice = `The window is ${ctx.pct}% full (≥ ${clearPct}%). Keep working. Claude Code auto-compacts at the window; write a handoff file as a BACKUP (not as a stopping point) and continue the task.`;
      } else if (ctx) {
        advice = 'The window is fine; the cost comes from calls × window — consider splitting the work or dispatching mechanical work to cheaper hands.';
      } else {
        advice = 'No window reading is available, so the window itself is not judged; if the work is mechanical, consider splitting it or dispatching it to cheaper hands.';
      }
      const msg = `cost-tracker: session ${session} has read ${fmt(cacheRead)} cache tokens cumulatively across ${fmt(calls)} calls (threshold ${fmt(next)}) — ${spend}; this is a cost sum (calls × window), not window fill. ${ctxText}. ${advice}`;
      process.stderr.write(`${msg}\n`);
      try {
        const sid = input.session_id;
        const qtext = msg;
        if (typeof sid === 'string' && sid.length > 0 && require('./_shared/advisory-sink.js').advisoryMode('cost_tracker') === 'sink') {
          // P7a advisory bridge: the owner's nudge goes to <live>/advisories/<sid>.jsonl (shown by the live mod), not the
          // model's context. AUTOPILOT_ADVISORY_BRIDGE_COST_TRACKER=inject restores the advisory-queue -> advisory-relay path.
          require('./_shared/advisory-sink.js').writeAdvisory({ sid, kind: 'cost-tracker', severity: 'warn', text: qtext });
        } else if (typeof sid === 'string' && sid.length > 0) {
          const { resolveLiveDir, sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
          const qdir = path.join(resolveLiveDir().base, 'advisory-queue');
          fs.mkdirSync(qdir, { recursive: true });
          const qfile = path.join(qdir, `${sanitizeSessionId(sid)}.jsonl`);
          const qfd = fs.openSync(qfile, 'a');
          try {
            fs.writeSync(qfd, `${JSON.stringify({ ts: new Date().toISOString(), source: 'cost-tracker', text: qtext })}\n`);
          } finally { fs.closeSync(qfd); }
          const qlines = fs.readFileSync(qfile, 'utf8').split('\n').filter((l) => l.length > 0);
          const qents = [];
          for (const ql of qlines) {
            try { qents.push(JSON.parse(ql)); } catch {
              process.stderr.write('cost-tracker: debug dropped corrupt advisory-queue line\n');
            }
          }
          const qdump = () => qents.map((e) => `${JSON.stringify(e)}\n`).join('');
          while (qents.length > 20) {
            qents.shift();
            process.stderr.write('cost-tracker: debug dropped advisory-queue entry (cap eviction)\n');
          }
          while (qents.length > 1 && Buffer.byteLength(qdump(), 'utf8') > 8192) {
            qents.shift();
            process.stderr.write('cost-tracker: debug dropped advisory-queue entry (cap eviction)\n');
          }
          if (qents.length === 1 && Buffer.byteLength(qdump(), 'utf8') > 8192) {
            let t = typeof qents[0].text === 'string' ? qents[0].text : '';
            while (t.length > 0 && Buffer.byteLength(`${JSON.stringify({ ...qents[0], text: t })}\n`, 'utf8') > 8192) t = t.slice(0, -1);
            qents[0].text = t;
            process.stderr.write('cost-tracker: debug dropped advisory-queue entry (cap eviction)\n');
          }
          const tmpPath = `${qfile}.tmp.${process.pid}`;
          fs.writeFileSync(tmpPath, qdump());
          fs.renameSync(tmpPath, qfile);
        } else {
          process.stderr.write('cost-tracker: debug missing/empty session_id; advisory not enqueued\n');
        }
      } catch { /* queue is best-effort */ }
      writeCursor({ cache_read_warned: next });
    }
  } catch { /* report is best-effort */ }
}

try {
  // Read fd 0 (the '/dev/stdin' PATH ENXIOs in this env; fd 0 carries the payload).
  let raw;
  try { raw = fs.readFileSync(0, 'utf8'); }
  catch { raw = fs.readFileSync('/dev/stdin', 'utf8'); }
  const input = JSON.parse(raw);

  // Opt-out: the env var itself (settings.json `env` block or the shell).
  if (process.env.AUTOPILOT_COST_TRACKER === 'false') process.exit(0);

  const session = input.session_id || process.env.CLAUDE_CODE_SESSION_ID ||
    process.env.CLAUDE_SESSION_ID || 'unknown';

  // Locate the transcript: payload field first, then UUID glob fallback. The
  // glob keys on session_id (the UUID == transcript filename) — prefer the
  // payload's session_id (what `session` above uses) over the env var, else a
  // payload with session_id but an unusable transcript_path silently loses its
  // metrics when CLAUDE_CODE_SESSION_ID is unset.
  // SubagentStop: the mainline transcript is what the cursor and the `subagents/`
  // dir key off. The payload's `transcript_path` is it — or the ended agent's own
  // file under it, remapped to its mainline. No mainline to book into → write nothing.
  const isSubagentStop = input.hook_event_name === 'SubagentStop';
  let tpath = input.transcript_path;
  if (isSubagentStop && tpath) {
    const main = mainTranscriptOf(tpath);
    if (main !== null) {
      if (fs.existsSync(main)) tpath = main; else process.exit(0);
    }
  }
  if (!tpath || !fs.existsSync(tpath)) {
    tpath = resolveTranscriptPath({
      sessionId: input.session_id || process.env.CLAUDE_CODE_SESSION_ID,
    });
  }
  if (!tpath) process.exit(0);

  const metricsDir = metricsDirOf();
  const cursorDir = path.join(metricsDir, '.cursors');
  const cursorFile = path.join(cursorDir, `${sanitizeSession(session)}.json`);
  const costsFile = costsFileOf();
  registerLedger(path.resolve(costsFile));

  fs.mkdirSync(cursorDir, { recursive: true });
  runExclusive(cursorFile, session, tpath, (file) => logNewTurns({ input, session, tpath: file, cursorFile, costsFile, subagentOnly: isSubagentStop }));
  process.exit(0);
} catch (e) {
  process.stderr.write(`cost-tracker error: ${e.message}\n`);
  process.exit(0);
}

