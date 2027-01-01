#!/usr/bin/env node
/**
 * context-land-gate — Stop hook (default-on). PROMPT ONLY since 2026-12 (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ):
 * this hook never emits decision:block and never blocks a stop — every message it produces is a
 * one-per-session-per-tier prompt on stderr, exit 0. (Before that it blocked at most twice per fire
 * until a handoff newer than the fire existed; the 2026-12-05 study counted 3757 blocks on the ctl
 * seat, the fleet's most, for a message that only ever asked for a handoff note.)
 *
 * hooks/context-budget.js records the first T2 / T3 land-checklist fire per tier in the per-session
 * state file (`landFire.<tier> = {at, ...}`; `st.tierPrompted.<tier>` marks a tier already prompted).
 * This hook compares that fire time with the mtime of the session's handoff file and:
 *   - handoff older than the fire (or missing): the first two stops for that tier append a prompt
 *     line to stderr (the handoff ask) and count it in the state (`tierPrompted`); the third stop
 *     stores a machine handoff itself (fleet seat: via handoff-write; otherwise the session handoff
 *     file) so the next stop takes the landed/clear path. A fire is never prompted a third time.
 *   - handoff written after the fire (any tier, any seat): mark the fires done and return. No stdout.
 *     With context_budget.auto_restart on, one courier request is sent (hooks/lib/seat-auto-restart.js
 *     requestAfterHandoff: `fleet seat clear` unless context_budget.auto_action is restart; 10 min cooldown,
 *     excluded seats skipped). Never in the give-up path.
 *     Every later stop is allowed.
 * Seat store check (P2): a session whose fleet address resolves is judged on `scripts/lib/handoff-note-validate.js`
 * gateStatus (LATEST_WITH_NOTE is a freshly written, schema-valid model section, not older than the last open_ids
 * change; never mtime). Not valid: the first stop prompts once telling the model to call scripts/handoff-note.js;
 * every later stop for the same fire is silent. (The old give-up path also ran `handoff-write --trigger stop
 * --no-carry` and recorded a `landAudit` line; both are gone with the blocks — a prompt hook never writes
 * handoffs and never gives up.)
 * A session with no fleet seat keeps the file-mtime check below.
 * Handoff file candidates: the path the checklist names ($XDG_RUNTIME_DIR/autopilot/handoff/<sid>.md, else
 * <live base>/handoff/<sid>.md) and the skill's manual route (scripts/resolve-repo-placement.js handoff --route manual).
 * A fire counts only while st.lastContext >= the tier threshold recorded at the fire (else cfg t2/t3); a stale fire is dropped.
 * Skips: context_budget mode off, subagent payloads (agent_id), no state file, no fire recorded.
 * A retried Stop (`stop_hook_active`) never prompts; it still clears when the handoff is already written.
 * Skill landing: learn / distill / handoff / dev-flow (state `skillLanding`, written by context-budget on Skill)
 * or a T2/T3 fire whose handoff already has a model section, require `landing` rows
 * (`<path>@<sha>` | `task:<id>` | `drop:<reason>` | `none`). At most one prompt per session; the next Stop
 * allows and appends one line to `$XDG_RUNTIME_DIR/autopilot/landing-spool.jsonl` (else the live dir).
 * A fleet seat is judged only on the seat-store note (`gateStatus().path`). Session and manual handoff
 * files are not landing candidates for that seat, so an older `none` cannot mask the store.
 * `path@sha` is checked with local `git cat-file -e` only. The child has `GIT_NO_LAZY_FETCH=1` so a
 * partial clone cannot fetch missing objects. Every row shares one budget under the hook
 * limit; a row that would exhaust it spools `fail-open:timeout` instead of starting another git.
 * A legacy handoff with no model section stays on the mtime gate above.
 * Fail-open: bad stdin, a non-ENOENT state-file error, any other read error, exception, git missing,
 * or git timeout exits 0 and writes one spool line. A missing state file still skips with no spool.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { readContextBudget } = require('../scripts/lib/config-path.js');

// Heavy modules load lazily, only on the paths that use them: a plain Q&A stop (no fire, no
// landing skill) must not pay for compaction-handoff's mission graph, the seat store, or the
// in-flight fleet probe. Each loader memoizes per process; the session id, seat and gate
// verdict are fixed for one run, so the single-value memos below are exact, not caches.
let _liveDir = null;
function liveDir() {
  if (!_liveDir) _liveDir = require('../scripts/lib/live-state-dir.js').resolveLiveDir();
  return _liveDir;
}
let _liveDirQuiet = null;
function liveDirQuiet() {
  if (!_liveDirQuiet) _liveDirQuiet = require('../scripts/lib/live-state-dir.js').resolveLiveDir({ warn: () => {} });
  return _liveDirQuiet;
}
let _budgetLib = null;
function budgetLib() {
  if (!_budgetLib) _budgetLib = require('./context-budget-lib.js');
  return _budgetLib;
}
// The state dir without resolving the live dir: AUTOPILOT_CONTEXT_BUDGET_DIR
// pins it, so a stop that only needs the state file never pays the live-dir
// probe (findmnt). The live dir is resolved only when the override is absent
// (the state file lives under it) or a later branch needs it.
function stateDirOf() {
  return process.env.AUTOPILOT_CONTEXT_BUDGET_DIR || budgetLib().stateDirOf(liveDir().base);
}
let _noteValidate = null;
function noteValidate() {
  if (!_noteValidate) _noteValidate = require('../scripts/lib/handoff-note-validate.js');
  return _noteValidate;
}
let _seatAutoRestart = null;
function seatAutoRestart() {
  if (!_seatAutoRestart) _seatAutoRestart = require('./lib/seat-auto-restart.js');
  return _seatAutoRestart;
}
let _handoffProfiles = null;
function handoffProfiles() {
  if (!_handoffProfiles) _handoffProfiles = require('../scripts/lib/handoff-profiles/common.js');
  return _handoffProfiles;
}
let _gateHint = null;
function gateHint(fix, doc) {
  if (!_gateHint) _gateHint = require('./lib/gate-hint.js').gateHint;
  return _gateHint(fix, doc);
}
let _seatMemo = { done: false, value: null };
function seatForSession() {
  if (!_seatMemo.done) {
    _seatMemo.done = true;
    _seatMemo.value = budgetLib().storeSeat();
  }
  return _seatMemo.value;
}
let _gateMemo = { done: false, value: null };
function gateForSeat(seat) {
  if (!_gateMemo.done) {
    // A gateStatus throw must not poison the memo: the landing path catches
    // it and fail-opens, and the pending path needs the same throw, so only
    // memoize the returned verdict.
    const g = noteValidate().gateStatus(seat);
    _gateMemo.done = true;
    _gateMemo.value = g;
  }
  return _gateMemo.value;
}
function invalidateGateMemo() { _gateMemo = { done: false, value: null }; }
let _sessionHandoff = null;
function sessionHandoffPath(sid) {
  if (!_sessionHandoff) _sessionHandoff = budgetLib().sessionHandoffPath(sid);
  return _sessionHandoff;
}

const TIERS = ['t3', 't2', 'soft']; // highest first; soft asks only at Stop and only with nothing in flight (a written handoff clears anyway)
const HOOK_LIMIT_MS = 5000;
const GIT_BUDGET_MS = HOOK_LIMIT_MS - 500; // one shared budget, under the hook limit
const MIN_GIT_MS = 200;
let gitDeadline = 0;

function mtimeMs(p) {
  try { return fs.statSync(p).mtimeMs; } catch { return null; }
}

let _manualHandoff = { done: false, value: undefined };
function manualHandoffPath(cwd) {
  if (!_manualHandoff.done) {
    _manualHandoff.done = true;
    _manualHandoff.value = manualHandoffPathOnce(cwd);
  }
  return _manualHandoff.value;
}

// The manual route of scripts/resolve-repo-placement.js handoff --route manual,
// without loading that module: its require graph drags in task-runtime and the
// whole mission engine (~15 ms) and its repoIdentity() spawns git again for the
// same common dir. One `git rev-parse --git-common-dir` from cwd gives the same
// identity string (repoIdentity is exactly `git-common-dir:<realpath>`), and
// the repo name is the common dir's parent basename (repoName() in that
// module), so the <name>-<sha1(identity)[0:8]>.md answer is byte-identical —
// from a subdirectory too, not just the root. A git failure keeps the old
// fallback: <basename>-<sha1(cwd)>.md, where cwd is the realpath of the
// argument — the same key repoIdentity would use when it cannot be measured.
function manualHandoffPathOnce(cwd) {
  const crypto = require('crypto');
  const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');
  let identity = null;
  let commonReal = null;
  try {
    const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8', timeout: 2000 });
    if (r.status === 0) {
      const common = (r.stdout || '').trim();
      if (common) {
        try { commonReal = fs.realpathSync(common); } catch { commonReal = null; }
        if (commonReal) identity = `git-common-dir:${commonReal}`;
      }
    }
  } catch { /* no git: fallback below */ }
  let real;
  try { real = fs.realpathSync(cwd); } catch { real = cwd; }
  if (!identity) {
    return path.join(os.homedir(), '.autopilot', 'handoff-manual', `${path.basename(real)}-${sha1(real).slice(0, 8)}.md`);
  }
  const base = path.basename(commonReal);
  const name = base === '.git' ? path.basename(path.dirname(commonReal)) : base.replace(/\.git$/, '') || base;
  return path.join(os.homedir(), '.autopilot', 'handoff-manual', `${name}-${sha1(identity).slice(0, 8)}.md`);
}

function candidatePaths(sid, cwd) {
  const out = [sessionHandoffPath(sid)];
  try {
    const manual = manualHandoffPath(cwd);
    if (manual) out.push(manual);
  } catch { /* no repo: only the session path */ }
  return out;
}

// Prompt only: one stderr line per session per tier, never a decision:block, exit 0 (2026-12, Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ).
// The state file remembers which tiers were already prompted (`st.tierPrompted.<tier>`), so a repeated
// Stop for the same tier stays silent. gateHint keeps the fix+doc tail the gate-message lint requires.
function collectGitStatus(cwd) {
  const run = (args) => {
    try {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 2000 });
      return r.status === 0 ? String(r.stdout || '').trim() : '';
    } catch { return ''; }
  };
  const branch = run(['branch', '--show-current']);
  const head = run(['log', '-1', '--format=%H %s']);
  const dirty = run(['status', '--porcelain']).split('\n').filter(Boolean);
  return { branch, head, dirty };
}

// Machine handoff (third Stop, Fleet-Task 01MB11SHSSQ9JVTKN1QJVKE63K): the model never wrote a
// valid section after two prompts, so the program stores one itself — git state in the model
// section, fleet state in the machine section handoff-write collects. landing is 'none' (nothing
// landed this round) and the single step is a wait (no ticket ref the live check could reject).
// Returns { ok } and never throws: a failed machine write is recorded, not retried forever.
function writeMachineHandoff(seatName, role, sid, cwd, tier) {
  try {
    const g = collectGitStatus(cwd);
    const dirtyText = g.dirty.length ? `未提交 ${g.dirty.length} 檔：${g.dirty.slice(0, 5).join('、')}` : '工作樹乾淨';
    const note = {
      intent: `機器交接兜底（${tier.toUpperCase()} 第三次 Stop）：分支 ${g.branch || 'unknown'}，HEAD ${g.head || 'unknown'}，${dirtyText}`,
      next_steps: [{ kind: 'wait', text: `由程式自動產製的機器交接，模型未手寫：分支 ${g.branch || 'unknown'}、HEAD ${g.head || 'unknown'}、${dirtyText}。接手者先查在途 fleet 單再續做。`, who: '程式機器交接兜底' }],
      decisions: [],
      traps: [`git 狀態：分支 ${g.branch || 'unknown'}；HEAD ${g.head || 'unknown'}；${dirtyText}`],
      open_questions: [],
      landing: ['none'],
    };
    const r = require('../scripts/handoff-write.js').write({ seat: seatName, role, trigger: 'stop', noteObj: note, cwd, session_id: sid, timeoutMs: 3000 });
    return { ok: r.exit === 0 };
  } catch { return { ok: false }; }
}

function prompt(text) {
  process.stderr.write(`${text}\n`);
}

function spoolPath() {
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg) return path.join(xdg, 'autopilot', 'landing-spool.jsonl');
  return path.join(liveDirQuiet().base, 'landing-spool.jsonl');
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
  const { noteBody, parse } = noteValidate();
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
    try { kind = noteValidate().classifyLandingRow(row); } catch (e) { throw failOpen(e, 'fail-open:validator'); }
    if (!kind) return { ok: false, item: typeof row === 'string' && row ? row : 'missing' };
    if (kind.kind === 'path' && !gitHasPath(cwd, kind.sha, kind.path)) return { ok: false, item: row };
  }
  return { ok: true };
}

// null = this gate has nothing to say (legacy T2 mtime path, or landing is fine).
// {prompt} once, {spool} on the Stop after that one prompt.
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
  // Prompt only (2026-12): the old `landingGate.blocked` marker meant "already BLOCKED once"; it now means
  // "already PROMPTED once" (same key, same shape — a session that never blocks never writes it).
  if (st.landingGate && st.landingGate.blocked === true) return { spool: true, item: st.landingGate.item || 'missing' };
  if (!present) return { prompt: true, item: 'missing' };
  const judged = judgeLanding(rows, cwd);
  if (!judged.ok) return { prompt: true, item: judged.item };
  return null;
}

// true = defer (state written, a live worker exists). false = clear now (the caller requests it).
// Runs under the state lock with `st` freshly read from disk. The owner of the clear is decided here: when this Stop
// takes it, clearDefer is removed and written back BEFORE the request, so a worker (which re-reads under the same
// lock) sees it gone and exits. A deferral whose worker died (pid gone or heartbeat stale) gets a new worker.
function deferClear(st, stateFile, sid, tier, fireAt, stateDir, cfg, handoffAt, backgroundPayload = null, carry = null, afterStop = false) {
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
    // afterStop: the courier found the pane busy, which it is while this Stop runs. The worker sends once it is over.
    const d = afterStop ? { defer: true, reason: 'seat-busy' } : backgroundPayload && (seatAutoRestart().holdsUntilDone(backgroundPayload, { pastBackground: seatAutoRestart().clearsPastBackground(cfg) }) || Date.now() - bgSince < rc.maxS * 1000)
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
    if (cfg.machineHandoff) cur.machineHandoff = true;
    else delete cur.machineHandoff;
    // `calls` moves with every tool call: a changed value means the seat went back to work.
    if (afterStop) cur.afterStop = { at: Date.now(), calls: st.calls || 0, tries: 0 };
    else delete cur.afterStop;
    // The running list travels with the deferral, so the worker's clear can still put it in the handoff.
    if (carry) {
      cur.carry = {};
      for (const key of ['background_tasks', 'session_crons']) if (Object.hasOwn(carry, key)) cur.carry[key] = carry[key];
    }
    else delete cur.carry;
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
  // Cheap first: read the config and the payload before any module that spawns
  // or walks the fleet graph. A mode-off hook and a subagent payload exit here.
  const cfg = readContextBudget();
  if (cfg.mode === 'off') return;
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch {
    spoolLine('unknown', 'fail-open:payload');
    return;
  }
  if (!payload || payload.agent_id) return;

  const lib = budgetLib();
  const sid = lib.sessionIdOf(payload);
  spoolSid = sid;
  const stateFile = path.join(stateDirOf(), `${sid}.json`);
  const release = lib.lockStateFile(stateFile);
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
    // A Stop retried with stop_hook_active is never prompted again (a prompt is not a block; the retry
    // still spools the deferred landing audit while the landing is the one we already rejected). It does run the
    // clear path: a handoff written in a turn another Stop hook asked for must not wait for one more turn.
    const retried = payload.stop_hook_active === true;
    if (retried && st.landingGate && st.landingGate.blocked === true) spoolLine(sid, st.landingGate.item || 'missing');
    const fires = st && st.landFire && typeof st.landFire === 'object' ? st.landFire : null;
    // A fire only counts while the session's context is still at that tier's threshold (the threshold recorded at
    // the fire, else the configured one). A stale fire (context fell back after a compaction or restart, e.g. a
    // seat at 21% writing a handoff) is dropped: no prompt.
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
    // Cheap early return: nothing pending and no landing skill means no candidate
    // paths, no seat resolution and no store read. The .fires writeback in the
    // finally still runs, exactly as the old `if (!fires || pending.length === 0) return`
    // did after assessLanding found nothing.
    const skills = Array.isArray(st.skillLanding) && st.skillLanding.length > 0;
    if (!skills && pending.length === 0) return;

    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
    const paths = candidatePaths(sid, cwd);
    const seatForLanding = seatForSession();
    let landingPaths;
    if (seatForLanding) {
      // Fleet seats: the store note is the only landing source. A session or manual handoff must not override it.
      let notePath = null;
      try {
        const g = gateForSeat(seatForLanding);
        if (g && g.path) notePath = g.path;
      } catch (e) { throw failOpen(e, 'fail-open:validator'); }
      landingPaths = notePath ? [notePath] : [];
    } else {
      landingPaths = paths.slice();
    }
    const landing = assessLanding(st, landingPaths, cwd);
    if (landing && landing.spool && !retried) spoolLine(sid, landing.item);
    if (landing && landing.prompt) {
      if (retried) return;
      seatAutoRestart().logDecision(stateDirOf(), sid, 'skipped', 'landing-invalid');
      // Prompt once per session (the old key name stays so an older state file reads the same); the
      // spool line rides on the NEXT stop, exactly as the block spool did.
      st.landingGate = { blocked: true, item: landing.item };
      fs.writeFileSync(stateFile, JSON.stringify(st));
      prompt(`這次 session 跑了 learn、distill、handoff 或 dev-flow（或 T2/T3 的模型段已寫），但 landing 還沒交或不合格（${landing.item}）。每一列只能是 <path>@<sha>、task:<26 字 Crockford id>、drop:<原因> 或 none；path@sha 必須過本 repo 的 git cat-file。這是提示，同一 session 只提示這一次，不會擋你。`);
      return;
    }
    if (pending.length === 0) return;
    const newestFireAt = Math.max(...pending.map((t) => fires[t].at));
    // A seat with a fleet address is judged on its store: LATEST_WITH_NOTE must hold a valid, freshly written model
    // section newer than the last open_ids change (no mtime). A session without a fleet seat keeps the old file check.
    const seatName = seatForSession();
    let gate = seatName ? gateForSeat(seatName) : null;
    let landed = null;
    // The store note must also be at least as new as the fire (its index row ts): an old valid note does not land a new fire.
    const noteFresh = lib.noteCovers(st, gate, newestFireAt);
    if (gate) landed = noteFresh ? gate.path : null;
    else {
      for (const p of paths) {
        const m = mtimeMs(p);
        if (m !== null && m >= newestFireAt) { landed = p; break; }
      }
    }

    function handleLanded(handoffAtOverride) {
    // Handoff note written and valid: ask the courier (opt-in; fail-open; never in the give-up path).
    // Fires stay open when nothing was sent (failed / error / backoff / cooldown / courier skipped:*) and on the first
    // unknown reply (failed:* / timeout), which may be resent once. ok, the second unknown and the other skip-* close.
    // In-presence deferral: the human spoke less than defer_idle_s ago, so the clear waits for a pause. The fire stays open;
    // deferred-clear.js (detached) forces the clear on idle, on defer_max_s or on the hard trigger. Never gives the clear up.
    const handoffAt = handoffAtOverride !== undefined ? handoffAtOverride : (gate ? Date.parse(gate.ts) : mtimeMs(landed));
    let backgroundTimedOut = false;
    // A machine handoff is not the model's: until a newer note replaces it, the clear waits as it always did.
    // The override is only passed when the machine retries ran out. A note newer than the machine record is the model's.
    const machine = handoffAtOverride !== undefined
      || (st.machineHandoff && pending.includes(st.machineHandoff.tier) && !(handoffAt > Date.parse(st.machineHandoff.at)));
    const landCfg = machine ? { ...cfg, machineHandoff: true } : cfg;
    const pastBackground = seatAutoRestart().clearsPastBackground(landCfg);
    if (pastBackground) seatAutoRestart().annotateBackground(payload);
    if (cfg.autoRestart === true && seatAutoRestart().hasRunningBackgroundWork(payload, sid, process.env, { survivesClear: cfg.autoAction !== 'restart', pastBackground })) {
      if (deferClear(st, stateFile, sid, pending[0], newestFireAt, stateDirOf(), landCfg, handoffAt, payload, payload)) {
        st.autoRestart = { at: new Date().toISOString(), tier: pending[0], outcome: 'deferred', reason: 'background-work' };
        fs.writeFileSync(stateFile, JSON.stringify(st));
        // One spelling, one line: the state row and the log both say background-work; the spool line below
        // (restartDecision) is the same event, not a second deferral record.
        seatAutoRestart().logDecision(stateDirOf(), sid, 'skipped', 'background-work');
        restartLog('deferred: background-work');
        return;
      }
      const last = st.clearDeferLast;
      backgroundTimedOut = !!(last && last.forcedBy === 'background-timeout' && pending.includes(last.tier)
        && Number.isFinite(last.forcedAt) && fires[last.tier].at <= last.forcedAt);
    }
    if (!backgroundTimedOut && cfg.autoRestart === true && deferClear(st, stateFile, sid, pending[0], newestFireAt, stateDirOf(), landCfg, handoffAt, null, payload)) { restartLog('deferred: recent human input'); seatAutoRestart().logDecision(stateDirOf(), sid, 'skipped', 'recent-human-input'); return; }
    const ar = seatAutoRestart().requestAfterHandoff({ tier: pending[0], sid, state: st, stateDir: stateDirOf(), config: landCfg, payload, forceBackground: backgroundTimedOut, handoffAt, retryBusy: cfg.autoAction !== 'restart' });
    if (ar.outcome === 'courier-skipped' && ar.busy) deferClear(st, stateFile, sid, pending[0], newestFireAt, stateDirOf(), landCfg, handoffAt, null, payload, true);
    const logDecision = seatAutoRestart().logDecision;
    const reason = backgroundTimedOut ? 'background-timeout' : 'handoff-landed';
    logDecision(stateDirOf(), sid, ar.outcome === 'disabled' || ar.outcome.startsWith('skip-') && ar.outcome !== 'skip-backoff' ? 'skipped' : ar.outcome, ar.outcome === 'failed' || ar.outcome === 'unknown' || ar.outcome === 'courier-skipped' || ar.outcome === 'handoff-stale' ? `${reason} rc=${ar.rc} ${ar.stderr}` : ar.outcome.startsWith('skip-') || ar.outcome === 'disabled' ? ar.outcome.replace(/^skip-/, '') : reason);
    if (ar.gaveUp) logDecision(stateDirOf(), sid, 'gave-up', reason);
    restartLog(`${ar.outcome}: ${ar.reason || ar.rc || 'handoff landed'}`);
    // A handoff_stale refusal is not a failure and never closes the fire: the seat is told, once per
    // session, that its handoff is older than its current conversation and to rewrite it before ending
    // the turn, and the next Stop re-sends the clear (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6).
    if (ar.outcome === 'handoff-stale' && !retried && !st.stalePrompted) {
      st.stalePrompted = true;
      prompt(`交接太舊：這份交接比席位 ${seatName || '（本席位）'} 的對話還舊（對話已經往前走）。請重新寫交接（照最新對話內容）再結束這一輪；交接寫完就結束這一輪，清對話會自動送。這是提示，同一 session 只提示這一次，不會擋你。${gateHint('重新寫交接後再結束 turn', 'autopilot:handoff')}`);
    }
    const retry = ar && !ar.gaveUp && (ar.outcome === 'failed' || ar.outcome === 'error' || ar.outcome === 'skip-backoff' || ar.outcome === 'skip-cooldown' || ar.outcome === 'deferred'
      || ar.outcome === 'courier-skipped' || (ar.outcome === 'handoff-stale' && !ar.final) || (ar.outcome === 'unknown' && !ar.final));
    if (!retry) {
      for (const t of pending) fires[t].done = true;
    }
    fs.writeFileSync(stateFile, JSON.stringify(st));
    return;
    }

    if (landed) { handleLanded(); return; }

    if (retried) return; // asking is a prompt: never on a retried Stop
    // Not landed: the soft trigger's ASK waits until nothing is in flight (hard t2/t3 asks now). A landed handoff
    // is cleared above whatever is in flight; only unrecognised background rows hold it (hasRunningBackgroundWork).
    if (pending.every((t) => t === 'soft')) {
      let busy = false;
      try {
        busy = handoffProfiles().inFlightBusy(handoffProfiles().inFlightSource({ timeoutMs: 1500, cwd, env: process.env, sessionId: sid }));
      } catch { busy = false; }
      if (busy) { seatAutoRestart().logDecision(stateDirOf(), sid, 'skipped', 'in-flight'); return; }
    }
    seatAutoRestart().logDecision(stateDirOf(), sid, 'skipped', 'not-landed');
    // Prompt twice per session per tier (Fleet-Task 01MB11SHSSQ9JVTKN1QJVKE63K): `st.tierPrompted.<tier>`
    // is a count (a legacy `true` reads as 1). The first Stop prompts, the second Stop (still not
    // landed) prompts again; the third Stop stores a machine handoff itself and the next Stop takes
    // the normal landed/clear path. Once a machine handoff is recorded, never prompt again.
    if (!st.tierPrompted || typeof st.tierPrompted !== 'object') st.tierPrompted = {};
    const top = pending[0];
    const count = st.tierPrompted[top] === true ? 1 : (Number.isFinite(st.tierPrompted[top]) ? st.tierPrompted[top] : 0);
    if (count >= 2) {
    // Third Stop and beyond (count >= 2): store a machine handoff itself, then take the
    // landed/clear path in THIS Stop — the session may end here, so waiting for a fourth Stop
    // would leave the seat occupied. A failed write is retried at most MACHINE_MAX_ATTEMPTS
    // times in total; after that the existing clear path runs anyway (bounded, never stuck).
    const MACHINE_MAX_ATTEMPTS = 3;
    let prevAttempt = st.machineHandoff && st.machineHandoff.tier === top ? st.machineHandoff : null;
    // ok alone is not done: only confirmed === true is done. A write whose same-Stop re-check did not
    // confirm — including legacy states written before the confirmed field existed — must keep
    // re-checking on later Stops, bounded by the same attempts cap.
    function confirmMachineNote(seat) {
      invalidateGateMemo();
      const g2 = gateForSeat(seat);
      if (g2 && lib.noteCovers(st, g2, newestFireAt)) { gate = g2; landed = g2.path; return true; }
      return false;
    }
    // A confirmed attempt only silences later Stops while its note still covers the newest
    // fire. A NEW fire after the confirmed note must re-prompt/re-hand-off, not stay silent
    // forever (guard finding, codex FIX-THEN-SHIP on the restore): re-verify against
    // newestFireAt; uncovered (or no seat to re-check) falls through to a fresh write.
    if (prevAttempt && prevAttempt.ok && prevAttempt.confirmed === true) {
      if (prevAttempt.seat && confirmMachineNote(prevAttempt.seat)) return; // still covered; landed path owns the clear
      prevAttempt = null;
    }
    if (prevAttempt && (prevAttempt.attempts || 0) >= MACHINE_MAX_ATTEMPTS) {
      st.machineHandoff = { ...prevAttempt, exhausted: true };
      fs.writeFileSync(stateFile, JSON.stringify(st));
      handleLanded(Date.now());
      return;
    }
    if (prevAttempt && prevAttempt.ok && prevAttempt.confirmed !== true) {
      const seat = prevAttempt.seat || seatName;
      if (seat && confirmMachineNote(seat)) {
        st.machineHandoff = { ...prevAttempt, confirmed: true };
        fs.writeFileSync(stateFile, JSON.stringify(st));
        handleLanded();
        return;
      }
      st.machineHandoff = { ...prevAttempt, attempts: (prevAttempt.attempts || 0) + 1 };
      fs.writeFileSync(stateFile, JSON.stringify(st));
      return;
    }
    let ok = false;
    let storeSeatName = seatName || null;
    if (storeSeatName) {
      const role = storeSeatName === 'pm--claude' || require('./_shared/fleet-seat.js').resolveFleetSeat(payload) === 'pm' ? 'pm' : 'worker';
      ok = writeMachineHandoff(storeSeatName, role, sid, cwd, top).ok;
    } else {
      // No fleet seat from the payload: still go through the handoff-note store flow when an
      // identity can be resolved; otherwise the session handoff file carries git state plus
      // whatever in-flight fleet state the local sources can see.
      const member = lib.ownerMember();
      if (member && require('../scripts/lib/handoff-store.js').validSeat(member)) {
        storeSeatName = member;
        ok = writeMachineHandoff(member, 'worker', sid, cwd, top).ok;
      } else {
        try {
          const g = collectGitStatus(cwd);
          let fleetLine = '在途 fleet 狀態：unknown（無 identity）';
          try {
            const src = handoffProfiles().inFlightSource({ timeoutMs: 1500, cwd, env: process.env, sessionId: sid });
            fleetLine = `在途 fleet 狀態：${JSON.stringify(src)}`;
          } catch { /* keep unknown */ }
          const sessionPath = paths[0];
          fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
          fs.writeFileSync(sessionPath, `# 機器交接兜底（${top.toUpperCase()} 第三次 Stop）\n\n分支：${g.branch || 'unknown'}\nHEAD：${g.head || 'unknown'}\n未提交：${g.dirty.length ? g.dirty.join('\n') : '（工作樹乾淨）'}\n${fleetLine}\nlanding: none\n`);
          ok = true;
        } catch { ok = false; }
      }
    }
    const attempts = (prevAttempt ? (prevAttempt.attempts || 0) : 0) + 1;
    if (!ok) {
      st.machineHandoff = { tier: top, at: new Date().toISOString(), ok, confirmed: false, attempts, seat: storeSeatName };
      fs.writeFileSync(stateFile, JSON.stringify(st));
      seatAutoRestart().logDecision(stateDirOf(), sid, 'skipped', 'machine-handoff-failed');
      return;
    }
    // Stored: clear in this same Stop when a fresh re-check confirms a covering note;
    // otherwise record unconfirmed and let later Stops re-check within the attempts cap.
    if (storeSeatName) {
      if (confirmMachineNote(storeSeatName)) {
        st.machineHandoff = { tier: top, at: new Date().toISOString(), ok: true, confirmed: true, attempts, seat: storeSeatName };
        fs.writeFileSync(stateFile, JSON.stringify(st));
        handleLanded();
      } else {
        st.machineHandoff = { tier: top, at: new Date().toISOString(), ok: true, confirmed: false, attempts, seat: storeSeatName };
        fs.writeFileSync(stateFile, JSON.stringify(st));
      }
    } else {
      st.machineHandoff = { tier: top, at: new Date().toISOString(), ok: true, confirmed: true, attempts, seat: null };
      fs.writeFileSync(stateFile, JSON.stringify(st));
      landed = paths[0];
      handleLanded();
    }
    return;
    }
    const sessionPath = paths[0];
    if (gate) {
      const role = seatName === 'pm--claude' || require('./_shared/fleet-seat.js').resolveFleetSeat(payload) === 'pm' ? 'pm' : 'worker';
      const cmd = `node ${path.join(__dirname, '../scripts/handoff-note.js')} --seat ${seatName} --role ${role} --trigger stop --json-file <你的 JSON 檔>`;
      const why = gate.valid ? `store 裡最新的交接（${gate.file}）比這次 ${top.toUpperCase()} 觸發時間舊` : gate.reason;
      const need = `席位 ${seatName} 的交接模型段還沒交或不合格（${why}）。只寫 session 檔不算，store 才是唯一正本。先回答落地清單、把沒寫回 repo 的東西落地，再用 \`${cmd}\` 交一份 JSON（欄位與規則見 autopilot:handoff skill；被拒會逐欄說明原因）。`;
      st.tierPrompted[top] = count + 1;
      prompt(`Context ${top.toUpperCase()} 已觸發。${need}${count === 0 ? '這是第一次提示；下一次 Stop 還沒交會再提示一次，再沒有會由程式自動產機器交接存檔。' : '這是第二次提示；下一次 Stop 還沒交會由程式自動產機器交接存檔。'}交接寫完就結束這一輪，清對話會自動送。清完對話先收在途單，再補單。${gateHint('用 handoff-note 交模型段 JSON，再結束 turn', 'autopilot:handoff')}`);
      fs.writeFileSync(stateFile, JSON.stringify(st));
      return;
    }
    st.tierPrompted[top] = count + 1;
    prompt(`Context ${top.toUpperCase()} 已觸發，但 handoff 檔還沒寫（或比觸發時間舊）。先回答落地清單、把沒寫回 repo 的東西落地，再執行 /handoff（autopilot:handoff skill），handoff 寫到 ${sessionPath}。${count === 0 ? '這是第一次提示；下一次 Stop 還沒交會再提示一次，再沒有會由程式自動產機器交接存檔。' : '這是第二次提示；下一次 Stop 還沒交會由程式自動產機器交接存檔。'}交接寫完就結束這一輪，清對話會自動送。清完對話先收在途單，再補單。`
      + gateHint('先回答落地清單並執行 /handoff（handoff 要新於觸發時間），再結束 turn', 'autopilot:handoff'));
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
