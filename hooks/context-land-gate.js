#!/usr/bin/env node
/**
 * context-land-gate — Stop hook (default-on).
 *
 * hooks/context-budget.js records the first T2 / T3 land-checklist fire per tier in the per-session
 * state file (`landFire.<tier> = {at, blocks, done}`). This hook compares that fire time with the mtime
 * of the session's handoff file and:
 *   - handoff older than the fire (or missing): PM first attempts a scripted snapshot; otherwise blocks
 *     the stop, reason = run /handoff. At most 2 blocks
 *     per tier fire; the 3rd stop is allowed and one audit line is appended to the state (`landAudit`).
 *   - handoff written after the fire (any tier, any seat): mark the fires done and return. No stdout.
 *     With context_budget.auto_restart on, one courier request is sent (hooks/lib/seat-auto-restart.js
 *     requestAfterHandoff: `fleet seat clear` unless context_budget.auto_action is restart; 10 min cooldown,
 *     excluded seats skipped). Never in the give-up path.
 *     Every later stop is allowed.
 * Seat store check (P2): a session whose fleet address resolves is judged on `scripts/lib/handoff-note-validate.js`
 * gateStatus (LATEST_WITH_NOTE is a freshly written, schema-valid model section, not older than the last open_ids
 * change; never mtime). Not valid: block up to 3 times telling the model to call scripts/handoff-note.js; then let go,
 * run `handoff-write --trigger stop --no-carry` (writes `model_note: missing`) and append one `landAudit` line.
 * A session with no fleet seat keeps the file-mtime check below.
 * Handoff file candidates: the path the checklist names ($XDG_RUNTIME_DIR/autopilot/handoff/<sid>.md, else
 * <live base>/handoff/<sid>.md) and the skill's manual route (scripts/resolve-repo-placement.js handoff --route manual).
 * A fire counts only while st.lastContext >= the tier threshold recorded at the fire (else cfg t2/t3); a stale fire is dropped.
 * Skips: context_budget mode off, subagent payloads (agent_id), no state file, no fire recorded.
 * A retried Stop (`stop_hook_active`) does not block again; if this session already blocked on landing,
 * that retry still appends the deferred spool line before returning.
 * Skill landing: learn / distill / handoff / dev-flow (state `skillLanding`, written by context-budget on Skill)
 * or a T2/T3 fire whose handoff already has a model section, require `landing` rows
 * (`<path>@<sha>` | `task:<id>` | `drop:<reason>` | `none`). At most one block per session; the next Stop
 * allows and appends one line to `$XDG_RUNTIME_DIR/autopilot/landing-spool.jsonl` (else the live dir).
 * A fleet seat is judged only on the seat-store note (`gateStatus().path`). Session and manual handoff
 * files are not landing candidates for that seat, so an older `none` cannot mask the store.
 * `path@sha` is checked with local `git cat-file -e` only. The child has `GIT_NO_LAZY_FETCH=1` so a
 * partial clone cannot fetch missing objects. Every row shares one budget under the five-second hook
 * limit; a row that would exhaust it spools `fail-open:timeout` instead of starting another git.
 * A legacy handoff with no model section stays on the mtime gate above.
 * Fail-open: bad stdin, a non-ENOENT state-file error, any other read error, exception, git missing,
 * or git timeout exits 0 and writes one spool line. A missing state file still skips with no spool.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { readContextBudget } = require('../scripts/lib/config-path.js');
const { resolveLiveDir } = require('../scripts/lib/live-state-dir.js');
const { resolveFleetSeat } = require('./_shared/fleet-seat.js');
const { lockStateFile, sessionIdOf, stateDirOf, sessionHandoffPath, storeSeat } = require('./context-budget-lib.js');
const { gateHint } = require('./lib/gate-hint.js');
const { requestAfterHandoff } = require('./lib/seat-auto-restart.js');
const { inFlightSource, inFlightBusy } = require('../scripts/lib/handoff-profiles/common.js');
const { gateStatus, noteBody, parse, classifyLandingRow } = require('../scripts/lib/handoff-note-validate.js');

const MAX_BLOCKS = 2;
const NOTE_MAX_BLOCKS = 3; // seat store path: three blocks, then the gate writes a `model_note: missing` handoff and lets go
const TIERS = ['t3', 't2', 'soft']; // highest first; soft asks only at Stop and only with nothing in flight
const HOOK_LIMIT_MS = 5000;
const GIT_BUDGET_MS = HOOK_LIMIT_MS - 500; // one shared budget, under the hook limit
const MIN_GIT_MS = 200;
let gitDeadline = 0;

function mtimeMs(p) {
  try { return fs.statSync(p).mtimeMs; } catch { return null; }
}

function candidatePaths(sid, cwd) {
  const out = [sessionHandoffPath(sid)];
  try {
    const { handoffPath } = require('../scripts/resolve-repo-placement.js');
    const manual = handoffPath(cwd, 'manual');
    if (manual) out.push(manual);
  } catch { /* no repo: only the session path */ }
  return out;
}

function giveUpWrite(seat, role, sid, cwd) {
  const r = spawnSync(process.execPath, [path.join(__dirname, '../scripts/handoff-write.js'), '--seat', seat, '--role', role, '--trigger', 'stop', '--no-carry', '--session-id', sid, '--cwd', cwd],
    { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  return r.error ? `handoff-write failed: ${r.error.code || r.error.message}` : `handoff-write exit ${r.status} (model_note: missing)`;
}

function block(reason) {
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
}

function spoolPath() {
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg) return path.join(xdg, 'autopilot', 'landing-spool.jsonl');
  return path.join(resolveLiveDir({ warn: () => {} }).base, 'landing-spool.jsonl');
}

function spoolLine(sid, item) {
  const file = spoolPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = { source: 'context-land-gate', item: String(item), session: String(sid || 'unknown'), ts: new Date().toISOString() };
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

function failOpen(err, code) {
  const e = err instanceof Error ? err : new Error(String(err));
  e.failOpen = true;
  e.item = code;
  return e;
}

// Model section or a whole-file JSON note. Missing file is absent, not an error.
function readLanding(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { sawModel: false, present: false };
    throw failOpen(e, 'fail-open:read');
  }
  const body = noteBody(text);
  if (body !== null) {
    const note = parse(body);
    if (!note) throw failOpen(new Error('unparsable model section'), 'fail-open:validator');
    if (!Object.prototype.hasOwnProperty.call(note, 'landing')) return { sawModel: true, present: false };
    return { sawModel: true, present: true, rows: note.landing };
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    let obj;
    try { obj = JSON.parse(trimmed); } catch (e) { throw failOpen(e, 'fail-open:validator'); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Object.prototype.hasOwnProperty.call(obj, 'landing')) {
      return { sawModel: false, present: false };
    }
    return { sawModel: false, present: true, rows: obj.landing };
  }
  return { sawModel: false, present: false };
}

function gitHasPath(cwd, sha, file) {
  const left = gitDeadline - Date.now();
  if (!(left > MIN_GIT_MS)) throw failOpen(new Error('landing git budget exhausted'), 'fail-open:timeout');
  const r = spawnSync('git', ['cat-file', '-e', `${sha}:${file}`], {
    cwd,
    timeout: left,
    encoding: 'utf8',
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
  if (r.error) {
    const timed = r.error.code === 'ETIMEDOUT' || /timed out/i.test(r.error.message || '');
    throw failOpen(r.error, timed ? 'fail-open:timeout' : 'fail-open:git');
  }
  return r.status === 0;
}

function judgeLanding(rows, cwd) {
  if (!Array.isArray(rows)) throw failOpen(new Error('landing type'), 'fail-open:validator');
  if (rows.length === 0) return { ok: false, item: 'missing' };
  for (const row of rows) {
    let kind;
    try { kind = classifyLandingRow(row); } catch (e) { throw failOpen(e, 'fail-open:validator'); }
    if (!kind) return { ok: false, item: typeof row === 'string' && row ? row : 'missing' };
    if (kind.kind === 'path' && !gitHasPath(cwd, kind.sha, kind.path)) return { ok: false, item: row };
  }
  return { ok: true };
}

// null = this gate has nothing to say (legacy T2 mtime path, or landing is fine).
// {block} once, {spool} on the Stop after that one block.
function assessLanding(st, paths, cwd) {
  const skills = Array.isArray(st.skillLanding) && st.skillLanding.length > 0;
  const fires = st.landFire && typeof st.landFire === 'object' ? st.landFire : {};
  const pending = TIERS.filter((t) => fires[t] && fires[t].done !== true);
  let sawModel = false;
  let present = false;
  let rows;
  for (const p of paths) {
    const got = readLanding(p);
    if (got.sawModel) sawModel = true;
    if (got.present) { present = true; rows = got.rows; }
  }
  if (!skills && !(pending.length > 0 && sawModel)) return null;
  if (st.landingGate && st.landingGate.blocked === true) return { spool: true, item: st.landingGate.item || 'missing' };
  if (!present) return { block: true, item: 'missing' };
  const judged = judgeLanding(rows, cwd);
  if (!judged.ok) return { block: true, item: judged.item };
  return null;
}

// true = defer (state written, a live worker exists). false = clear now (the caller requests it).
// Runs under the state lock with `st` freshly read from disk. The owner of the clear is decided here: when this Stop
// takes it, clearDefer is removed and written back BEFORE the request, so a worker (which re-reads under the same
// lock) sees it gone and exits. A deferral whose worker died (pid gone or heartbeat stale) gets a new worker.
function deferClear(st, stateFile, sid, tier, fireAt, stateDir, cfg, handoffAt, backgroundPayload = null) {
  let spawned = false;
  let wrote = false; // we put a clearDefer without a confirmed worker on disk
  let R = null;
  try {
    R = require('./lib/rolling-input.js');
    const rc = R.readConfig();
    const lp = R.lastPromptMs(R.rollingFile(R.seatKey()));
    // The deferral that is still open is the one to continue (defer_max_s counts from its first start): same fire, or its tier
    // is still an open fire (a higher tier firing meanwhile moves fireAt but is not a new deferral).
    const openTier = (t) => !!(t && st.landFire && st.landFire[t] && st.landFire[t].done !== true);
    const cd = st.clearDefer && (st.clearDefer.fireAt === fireAt || openTier(st.clearDefer.tier)) ? st.clearDefer : null;
    // A forced clear whose courier call failed leaves the fire open and clearDefer gone; the next Stop must not restart the clock.
    // clearDeferLast counts only for the fire it forced (that fire is not newer than the force).
    const last = !cd && st.clearDeferLast && openTier(st.clearDeferLast.tier)
      && Number.isFinite(st.clearDeferLast.forcedAt) && st.landFire[st.clearDeferLast.tier].at <= st.clearDeferLast.forcedAt ? st.clearDeferLast : null;
    // The background clock belongs to the deferral, not to this Stop: a clearDefer that carried it, else the forced
    // one that is still open (a background-timeout clear whose courier call failed retries on the next Stop instead
    // of deferring for another full maxS window), else now.
    const bgSince = (cd && Number.isFinite(cd.backgroundSince) && cd.backgroundSince)
      || (last && Number.isFinite(last.backgroundSince) && last.backgroundSince)
      || Date.now();
    const d = backgroundPayload && Date.now() - bgSince < rc.maxS * 1000
      ? { defer: true, reason: 'background-work' }
      : backgroundPayload ? { defer: false, reason: 'background-timeout' }
        : R.deferDecision({ now: Date.now(), lastPromptMs: lp, since: cd ? cd.since : (last ? last.since : null), idleS: rc.idleS, maxS: rc.maxS, ctx: st.lastContext, hard: cfg.hardTrigger });
    if (!d.defer) {
      if (st.clearDefer || d.reason === 'background-timeout') {
        st.clearDeferLast = { ...(cd || last || { since: bgSince, fireAt, tier, backgroundSince: bgSince }), forcedBy: d.reason, forcedAt: Date.now() };
        if (!backgroundPayload) {
          delete st.clearDeferLast.backgroundSince;
          delete st.clearDeferLast.backgroundPayload;
        }
        delete st.clearDefer;
        fs.writeFileSync(stateFile, JSON.stringify(st));
      }
      return false;
    }
    const cur = cd || { since: last && Number.isFinite(last.since) ? last.since : Date.now(), fireAt, tier };
    cur.fireAt = fireAt;
    cur.handoffAt = handoffAt;
    if (backgroundPayload) { cur.backgroundSince = bgSince; cur.backgroundPayload = backgroundPayload; }
    else {
      // No background work on this Stop: a snapshot left by an earlier one would keep deferred-clear.js deferring
      // for background-work until maxS instead of firing on human idle.
      delete cur.backgroundSince;
      delete cur.backgroundPayload;
    }
    // A worker whose heartbeat is stale but whose pid still exists is not replaced (no second worker).
    if (!cd || (!R.workerAlive(cur) && !R.pidExists(cur.pid))) {
      cur.hbFile = `${stateFile}.defer-hb`;
      cur.pid = null;
      cur.startedAt = Date.now();
      fs.writeFileSync(cur.hbFile, String(Date.now()));
      st.clearDefer = cur;
      fs.writeFileSync(stateFile, JSON.stringify(st)); // 1. the deferral is on disk before the worker can read it
      wrote = true;
      const child = spawn(process.execPath, [path.join(__dirname, 'lib/deferred-clear.js'), stateFile, sid, tier, stateDir], { detached: true, stdio: 'ignore', env: process.env });
      child.unref();
      spawned = true;
      wrote = false;
      cur.pid = child.pid; // 3. the pid is filled in afterwards
    }
    st.clearDefer = cur;
    fs.writeFileSync(stateFile, JSON.stringify(st));
    return true;
  } catch {
    // An exception never turns a deferral into an immediate clear while a worker exists or was just spawned.
    let worker = spawned;
    try { if (!worker && st.clearDefer && R && R.pidExists(st.clearDefer.pid)) worker = true; } catch { /* none */ }
    if (worker) { try { fs.writeFileSync(stateFile, JSON.stringify(st)); } catch { /* best effort */ } return true; }
    // spawn failed after the deferral was written: take it back, or a ghost deferral with no worker would stand
    if (wrote) { try { delete st.clearDefer; fs.writeFileSync(stateFile, JSON.stringify(st)); } catch { /* best effort */ } }
    return false; // no worker at all: clear now
  }
}

let spoolSid = 'unknown';
// One-shot audit of the auto-restart decision. Set only when the restart path actually ran (landed, deferred,
// or an error on that path); the spool stays silent on every other exit, as the landing tests require.
let restartDecision = null;
const restartLog = (msg) => { restartDecision = msg; };

function main() {
  gitDeadline = Date.now() + GIT_BUDGET_MS;
  const cfg = readContextBudget();
  if (cfg.mode === 'off') return;
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch {
    spoolLine('unknown', 'fail-open:payload');
    return;
  }
  if (!payload || payload.agent_id) return;

  const sid = sessionIdOf(payload);
  spoolSid = sid;
  const live = resolveLiveDir();
  const stateFile = path.join(stateDirOf(live.base), `${sid}.json`);
  const release = lockStateFile(stateFile);
  let st;
  try {
    try { fs.statSync(stateFile); } catch (e) {
    if (e.code === 'ENOENT') {
      try {
        const recovered = JSON.parse(fs.readFileSync(`${stateFile}.fires`, 'utf8'));
        if (!recovered.landFire || !Number.isFinite(recovered.lastContext)) throw new Error('no recorded fire');
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(stateFile, JSON.stringify(recovered), { flag: 'wx' });
      } catch (err) {
        // No state and no usable fire record: nothing to recover, stay silent (pre-existing contract).
        if (err.code !== 'EEXIST') return;
      }
    } else {
    spoolLine(sid, 'fail-open:state');
    return;
    }
    }
    try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {
      spoolLine(sid, 'fail-open:corrupt-state');
      return;
    }
    // A blocked Stop is retried with stop_hook_active. That retry must not block again, but the
    // deferred landing audit still has to be spooled while the landing is the one we already rejected.
    if (payload.stop_hook_active) {
      if (st.landingGate && st.landingGate.blocked === true) spoolLine(sid, st.landingGate.item || 'missing');
      return;
    }
    const fires = st && st.landFire && typeof st.landFire === 'object' ? st.landFire : null;
    // A fire only counts while the session's context is still at that tier's threshold (the threshold recorded at
    // the fire, else the configured one). A stale fire (context fell back after a compaction or restart, e.g. a
    // seat at 21% writing a handoff) is dropped: no block.
    const ctxNow = Number.isFinite(st.lastContext) ? st.lastContext : 0;
    let dropped = false;
    if (fires) {
      for (const t of TIERS) {
        const f = fires[t];
        if (!f || f.done === true) continue;
        const thr = Number.isFinite(f.thr) ? f.thr : cfg[t];
        if (Number.isFinite(thr) && ctxNow < thr) { delete fires[t]; dropped = true; }
      }
      if (dropped) fs.writeFileSync(stateFile, JSON.stringify(st));
    }
    const pending = fires ? TIERS.filter((t) => fires[t] && fires[t].done !== true) : [];

    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
    const paths = candidatePaths(sid, cwd);
    const seatForLanding = storeSeat();
    let landingPaths;
    if (seatForLanding) {
      // Fleet seats: the store note is the only landing source. A session or manual handoff must not override it.
      let notePath = null;
      try {
        const g = gateStatus(seatForLanding);
        if (g && g.path) notePath = g.path;
      } catch (e) { throw failOpen(e, 'fail-open:validator'); }
      landingPaths = notePath ? [notePath] : [];
    } else {
      landingPaths = paths.slice();
    }
    const landing = assessLanding(st, landingPaths, cwd);
    if (landing && landing.spool) spoolLine(sid, landing.item);
    if (landing && landing.block) {
      require('./lib/seat-auto-restart.js').logDecision(stateDirOf(live.base), sid, 'skipped', 'landing-invalid');
      st.landingGate = { blocked: true, item: landing.item };
      fs.writeFileSync(stateFile, JSON.stringify(st));
      block(`這次 session 跑了 learn、distill、handoff 或 dev-flow（或 T2/T3 的模型段已寫），但 landing 還沒交或不合格（${landing.item}）。每一列只能是 <path>@<sha>、task:<26 字 Crockford id>、drop:<原因> 或 none；path@sha 必須過本 repo 的 git cat-file。同一 session 只擋這一次。`);
      return;
    }
    if (!fires || pending.length === 0) return;
    // Soft trigger waits until the turn ends and nothing is in flight. Hard (t2/t3) still blocks now.
    if (pending.every((t) => t === 'soft')) {
      let busy = false;
      try {
        busy = inFlightBusy(inFlightSource({ timeoutMs: 1500, cwd, env: process.env, sessionId: sid }));
      } catch { busy = false; }
      if (busy) { require('./lib/seat-auto-restart.js').logDecision(stateDirOf(live.base), sid, 'skipped', 'in-flight'); return; }
    }
    const newestFireAt = Math.max(...pending.map((t) => fires[t].at));
    // A seat with a fleet address is judged on its store: LATEST_WITH_NOTE must hold a valid, freshly written model
    // section newer than the last open_ids change (no mtime). A session without a fleet seat keeps the old file check.
    const seatName = storeSeat();
    const gate = seatName ? gateStatus(seatName) : null;
    let landed = null;
    // The store note must also be at least as new as the fire (its index row ts): an old valid note does not land a new fire.
    const noteFresh = gate && gate.valid && Date.parse(gate.ts) >= newestFireAt;
    if (gate) landed = noteFresh ? gate.path : null;
    else {
      for (const p of paths) {
        const m = mtimeMs(p);
        if (m !== null && m >= newestFireAt) { landed = p; break; }
      }
    }

    if (landed) {
      // Handoff note written and valid: ask the courier (opt-in; fail-open; never in the give-up path).
      // Fires close on every outcome except a courier call that failed (failed / error / skip-backoff): those stay
      // open and the next Stop retries, at most once a minute. disabled / skip-* close, so nothing re-runs per Stop.
      // In-presence deferral: the human spoke less than defer_idle_s ago, so the clear waits for a pause. The fire stays open;
      // deferred-clear.js (detached) forces the clear on idle, on defer_max_s or on the hard trigger. Never gives the clear up.
      const handoffAt = gate ? Date.parse(gate.ts) : mtimeMs(landed);
      let backgroundTimedOut = false;
      if (cfg.autoRestart === true && require('./lib/seat-auto-restart.js').hasRunningBackgroundWork(payload, sid)) {
        if (deferClear(st, stateFile, sid, pending[0], newestFireAt, stateDirOf(live.base), cfg, handoffAt, payload)) {
          st.autoRestart = { at: new Date().toISOString(), tier: pending[0], outcome: 'deferred', reason: 'background-work' };
          fs.writeFileSync(stateFile, JSON.stringify(st));
          // One spelling, one line: the state row and the log both say background-work; the spool line below
          // (restartDecision) is the same event, not a second deferral record.
          require('./lib/seat-auto-restart.js').logDecision(stateDirOf(live.base), sid, 'skipped', 'background-work');
          restartLog('deferred: background-work');
          return;
        }
        const last = st.clearDeferLast;
        backgroundTimedOut = !!(last && last.forcedBy === 'background-timeout' && pending.includes(last.tier)
          && Number.isFinite(last.forcedAt) && fires[last.tier].at <= last.forcedAt);
      }
      if (!backgroundTimedOut && cfg.autoRestart === true && deferClear(st, stateFile, sid, pending[0], newestFireAt, stateDirOf(live.base), cfg, handoffAt)) { restartLog('deferred: recent human input'); require('./lib/seat-auto-restart.js').logDecision(stateDirOf(live.base), sid, 'skipped', 'recent-human-input'); return; }
      const ar = requestAfterHandoff({ tier: pending[0], sid, state: st, stateDir: stateDirOf(live.base), config: cfg, payload, forceBackground: backgroundTimedOut, handoffAt });
      const logDecision = require('./lib/seat-auto-restart.js').logDecision;
      const reason = backgroundTimedOut ? 'background-timeout' : 'handoff-landed';
      logDecision(stateDirOf(live.base), sid, ar.outcome === 'disabled' || ar.outcome.startsWith('skip-') && ar.outcome !== 'skip-backoff' ? 'skipped' : ar.outcome, ar.outcome === 'failed' ? `${reason} rc=${ar.rc} ${ar.stderr}` : ar.outcome.startsWith('skip-') || ar.outcome === 'disabled' ? ar.outcome.replace(/^skip-/, '') : reason);
      if (ar.gaveUp) logDecision(stateDirOf(live.base), sid, 'gave-up', reason);
      restartLog(`${ar.outcome}: ${ar.reason || ar.rc || 'handoff landed'}`);
      const retry = ar && !ar.gaveUp && (ar.outcome === 'failed' || ar.outcome === 'error' || ar.outcome === 'skip-backoff' || ar.outcome === 'deferred');
      if (!retry) {
        for (const t of pending) fires[t].done = true;
      }
      fs.writeFileSync(stateFile, JSON.stringify(st));
      return;
    }

    require('./lib/seat-auto-restart.js').logDecision(stateDirOf(live.base), sid, 'skipped', 'not-landed');
    const hardBlock = cfg.t2HardBlock === true && Object.hasOwn(cfg.t2PctBySeat || {}, resolveFleetSeat(payload));

    if (!gate && resolveFleetSeat(payload) === 'pm') {
      const result = spawnSync(process.execPath, [path.join(__dirname, '../scripts/pm-handoff-write.js'), '--sid', sid],
        { encoding: 'utf8', timeout: 30000 });
      if (!result.error && result.status === 0 && String(result.stdout || '').trim()) {
        for (const t of pending) fires[t].done = true;
        fs.writeFileSync(stateFile, JSON.stringify(st));
        block(`handoff 已由腳本寫好（${result.stdout.trim()}），auto-clear 會接手；不必再轉告操作員。`);
        return;
      }
    }

    const top = pending[0];
    const f = fires[top];
    const sessionPath = paths[0];
    if (gate) {
      const role = seatName === 'pm--claude' || resolveFleetSeat(payload) === 'pm' ? 'pm' : 'worker';
      const cmd = `node ${path.join(__dirname, '../scripts/handoff-note.js')} --seat ${seatName} --role ${role} --trigger stop --json-file <你的 JSON 檔>`;
      const why = gate.valid ? `store 裡最新的交接（${gate.file}）比這次 ${top.toUpperCase()} 觸發時間舊` : gate.reason;
      const need = `席位 ${seatName} 的交接模型段還沒交或不合格（${why}）。只寫 session 檔不算，store 才是唯一正本。先回答落地清單、把沒寫回 repo 的東西落地，再用 \`${cmd}\` 交一份 JSON（欄位與規則見 autopilot:handoff skill；被拒會逐欄說明原因）。`;
      if (hardBlock) {
        f.blocks = (f.blocks || 0) + 1;
        fs.writeFileSync(stateFile, JSON.stringify(st));
        block(`Context ${top.toUpperCase()} 已觸發。${need}此席位沒有擋停次數上限。（第 ${f.blocks} 次擋停）${gateHint('用 handoff-note 交模型段 JSON，再結束 turn', 'autopilot:handoff')}`);
        return;
      }
      if ((f.blocks || 0) < NOTE_MAX_BLOCKS) {
        f.blocks = (f.blocks || 0) + 1;
        fs.writeFileSync(stateFile, JSON.stringify(st));
        block(`Context ${top.toUpperCase()} 已觸發。${need}（第 ${f.blocks}/${NOTE_MAX_BLOCKS} 次擋停）${gateHint('用 handoff-note 交模型段 JSON，再結束 turn', 'autopilot:handoff')}`);
        return;
      }
      const wrote = giveUpWrite(seatName, role, sid, cwd);
      for (const t of pending) fires[t].done = true;
      if (!Array.isArray(st.landAudit)) st.landAudit = [];
      st.landAudit.push(`${new Date().toISOString()} context-land-gate gave up: ${pending.join('+')} fired, no valid model section for ${seatName} after ${NOTE_MAX_BLOCKS} blocks (${gate.reason}); ${wrote}`);
      fs.writeFileSync(stateFile, JSON.stringify(st));
      return;
    }
    if (hardBlock) {
      f.blocks = (f.blocks || 0) + 1;
      fs.writeFileSync(stateFile, JSON.stringify(st));
      block(`Context ${top.toUpperCase()} 已觸發，但 handoff 檔還沒寫（或比觸發時間舊）。請先寫完 handoff 到 ${sessionPath} 才能結束；此席位沒有擋停次數上限。（第 ${f.blocks} 次擋停）`
        + gateHint('先回答落地清單並執行 /handoff（handoff 要新於觸發時間）', 'autopilot:handoff'));
      return;
    }
    if ((f.blocks || 0) < MAX_BLOCKS) {
      f.blocks = (f.blocks || 0) + 1;
      fs.writeFileSync(stateFile, JSON.stringify(st));
      block(`Context ${top.toUpperCase()} 已觸發，但 handoff 檔還沒寫（或比觸發時間舊）。先回答落地清單、把沒寫回 repo 的東西落地，再執行 /handoff（autopilot:handoff skill），handoff 寫到 ${sessionPath}。（第 ${f.blocks}/${MAX_BLOCKS} 次擋停）`
        + gateHint('先回答落地清單並執行 /handoff（handoff 要新於觸發時間），再結束 turn', 'autopilot:handoff'));
      return;
    }
    for (const t of pending) fires[t].done = true;
    if (!Array.isArray(st.landAudit)) st.landAudit = [];
    st.landAudit.push(`${new Date().toISOString()} context-land-gate gave up: ${pending.join('+')} fired, no handoff newer than the fire after ${MAX_BLOCKS} blocks`);
    fs.writeFileSync(stateFile, JSON.stringify(st));
  } finally {
    if (st) {
      try { fs.writeFileSync(`${stateFile}.fires`, JSON.stringify({ landFire: st.landFire || {}, lastContext: st.lastContext })); } catch { /* best effort */ }
    }
    if (release) { try { release(); } catch { /* ignore */ } }
  }
}

try { main(); } catch (e) {
  // The fail-open item already spooled one line; do not add a second (the landing contract is one line per event).
  // An exception thrown after restartLog(...) (e.g. writing stateFile back) would otherwise land a second line
  // alongside the fail-open one, so the restart audit is dropped: the fail-open line is the one event.
  restartDecision = null;
  try { spoolLine(spoolSid, (e && e.item) || 'fail-open:exception'); } catch { /* ignore */ }
  try { process.stderr.write(`context-land-gate error (fail-open): ${e.message}\n`); } catch { /* ignore */ }
}
// One audit line for the auto-restart decision, only when the restart path itself ran (restartLog set by the
// landed/deferred branches) — every other exit, including fail-open errors, stays silent so the landing spool
// keeps its existing one-line-per-event contract.
if (restartDecision !== null) { try { spoolLine(spoolSid, `auto-restart ${restartDecision}`); } catch { /* best effort */ } }
process.exit(0);
