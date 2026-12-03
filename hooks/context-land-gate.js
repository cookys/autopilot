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
 *   - handoff written after the fire: the first Stop after it blocks once more:
 *     - PM seat (`pm--claude`) or unresolvable fleet seat: tells the model to relay one copyable line to the
 *       operator (`read <path> 接續`, plugin can be updated and the session restarted).
 *     - Any other resolved fleet seat, T2 only: allowed silently, no restart ticket.
 *     - Any other resolved fleet seat, T3: dispatches one ops task to hangar (`fleet dispatch`) — or to
 *       `ops--claude` when the seat itself is `hangar--claude` — and tells the model not to relay to the
 *       operator; falls back to the operator relay if dispatch fails.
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
 * Fail-open: any error exits 0 with no decision.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { readContextBudget } = require('../scripts/lib/config-path.js');
const { resolveLiveDir } = require('../scripts/lib/live-state-dir.js');
const { ownerAddress } = require('../scripts/lib/fleet-task.js');
const { resolveFleetSeat } = require('./_shared/fleet-seat.js');
const { lockStateFile, sessionIdOf, stateDirOf, sessionHandoffPath, storeSeat } = require('./context-budget-lib.js');
const { gateHint } = require('./lib/gate-hint.js');
const { gateStatus } = require('../scripts/lib/handoff-note-validate.js');

const MAX_BLOCKS = 2;
const NOTE_MAX_BLOCKS = 3; // seat store path: three blocks, then the gate writes a `model_note: missing` handoff and lets go
const TIERS = ['t3', 't2']; // highest first
const HANGAR_MEMBER = 'hangar--claude';
const OPS_MEMBER = 'ops--claude';
const DISPATCH_TIMEOUT_MS = 20000;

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

function parseTaskId(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return '';
  try {
    const j = JSON.parse(raw);
    const id = (j && (j.id || j.task_id || (j.task && j.task.id))) || '';
    if (typeof id === 'string' && id.trim()) return id.trim();
  } catch { /* not JSON */ }
  const m = raw.match(/\b(01[0-9A-Z]{24})\b/);
  return m ? m[1] : '';
}

// The dispatch target is read from the fleet directory (`fleet peers --json`), never hardcoded: the courier of a member
// moves (hangar and ops left openclaw for cookys-ctl). Override: env var holding a full address. A live member wins over
// an offline one; no match returns null and the caller falls back to the operator relay.
function resolvePeerAddress(member, envName, fleetBin, env) {
  if (process.env[envName]) return process.env[envName];
  const r = spawnSync(fleetBin, ['peers', '--json'], { encoding: 'utf8', timeout: DISPATCH_TIMEOUT_MS, env });
  if (r.error || r.status !== 0) return null;
  let members;
  try { members = JSON.parse(r.stdout).members; } catch { return null; }
  if (!Array.isArray(members)) return null;
  const hits = members.filter((m) => m && m.member === member && m.namespace && m.courier);
  const best = hits.find((m) => m.state === 'live') || hits[0];
  return best ? `${best.namespace}/${best.courier}/${best.member}` : null;
}

function dispatchHangarRestart(sid, landed) {
  const selfAddr = ownerAddress() || String(process.env.AUTOPILOT_FLEET_ADDRESS || '').replace(/@.*$/, '').trim() || '未知';
  const member = selfAddr.includes('/') ? selfAddr.slice(selfAddr.lastIndexOf('/') + 1) : selfAddr;
  const isHangarSelf = member === HANGAR_MEMBER;
  const targetLabel = isHangarSelf ? 'ops' : 'hangar';
  const fleetBin = require('../scripts/lib/fleet-task.js').bin(process.env);
  const target = isHangarSelf
    ? resolvePeerAddress(OPS_MEMBER, 'AUTOPILOT_OPS_ADDRESS', fleetBin, process.env)
    : resolvePeerAddress(HANGAR_MEMBER, 'AUTOPILOT_HANGAR_ADDRESS', fleetBin, process.env);
  if (!target) return { ok: false, targetLabel, error: `${isHangarSelf ? OPS_MEMBER : HANGAR_MEMBER} not found in the fleet directory` };
  const text = `席位 ${selfAddr}（session ${sid}）已完成 handoff（${landed}）。plugin 可以更新、session 可以重啟；重啟後請對該席貼：read ${landed} 接續`;
  const env = { ...process.env };
  delete env.FLEET_AS_CLI;
  delete env.FLEET_FYI;
  const r = spawnSync(
    fleetBin,
    ['dispatch', target, '--size', 'XS', '--kind', 'ops', '--class', 'chat', '--priority', 'P3', '--priority-reason', 'seat restart request', text],
    { encoding: 'utf8', timeout: DISPATCH_TIMEOUT_MS, env }
  );
  if (r.error) {
    return { ok: false, targetLabel, error: r.error.code === 'ENOENT' ? 'no fleet binary' : r.error.message };
  }
  if (r.status !== 0) {
    const firstErr = String(r.stderr || '').trim().split('\n')[0] || 'no output';
    return { ok: false, targetLabel, error: `fleet dispatch exit ${r.status}: ${firstErr}` };
  }
  return { ok: true, targetLabel, taskId: parseTaskId(r.stdout) };
}

function main() {
  const cfg = readContextBudget();
  if (cfg.mode === 'off') return;
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  if (!payload || payload.agent_id) return;

  const sid = sessionIdOf(payload);
  const live = resolveLiveDir();
  const stateFile = path.join(stateDirOf(live.base), `${sid}.json`);
  if (!fs.existsSync(stateFile)) return;

  const release = lockStateFile(stateFile);
  try {
    let st;
    try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return; }
    const fires = st && st.landFire;
    if (!fires || typeof fires !== 'object') return;
    // A fire only counts while the session's context is still at that tier's threshold (the threshold recorded at
    // the fire, else the configured one). A stale fire (context fell back after a compaction or restart, e.g. a
    // seat at 21% writing a handoff) is dropped: no block, no restart dispatch.
    const ctxNow = Number.isFinite(st.lastContext) ? st.lastContext : 0;
    let dropped = false;
    for (const t of TIERS) {
      const f = fires[t];
      if (!f || f.done === true) continue;
      const thr = Number.isFinite(f.thr) ? f.thr : cfg[t];
      if (Number.isFinite(thr) && ctxNow < thr) { delete fires[t]; dropped = true; }
    }
    if (dropped) fs.writeFileSync(stateFile, JSON.stringify(st));
    const pending = TIERS.filter((t) => fires[t] && fires[t].done !== true);
    if (pending.length === 0) return;

    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
    const paths = candidatePaths(sid, cwd);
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

    const hardBlock = cfg.t2HardBlock === true && Object.hasOwn(cfg.t2PctBySeat || {}, resolveFleetSeat(payload));
    if (landed) {
      for (const t of pending) fires[t].done = true;
      fs.writeFileSync(stateFile, JSON.stringify(st));
      const seat = resolveFleetSeat(payload);
      // T2 only asks for the handoff; a restart ticket is dispatched at T3 (near the window) alone.
      if (seat && seat !== 'pm' && !pending.includes('t3')) return;
      const operatorMsg = `handoff 已寫好。請把下面這行原樣轉給操作員，並告訴他：plugin 可以更新、session 可以重啟了。\nread ${landed} 接續`;
      const operatorHint = gateHint('把上面一行原樣轉給操作員，然後再結束 turn', 'autopilot:handoff');
      if (seat && seat !== 'pm') {
        const res = dispatchHangarRestart(sid, landed);
        if (res.ok) {
          const taskLabel = res.taskId ? `task ${res.taskId}` : 'task';
          block(`handoff 已寫好，已自動派單給 ${res.targetLabel} 重啟（${taskLabel}），你不必再通知任何人，可以結束 turn。${gateHint('不必再通知任何人，直接結束 turn', 'autopilot:handoff')}`);
          return;
        }
        block(`${operatorMsg}\n（自動派單給 ${res.targetLabel || 'hangar'} 失敗：${res.error}）${operatorHint}`);
        return;
      }
      block(operatorMsg + operatorHint);
      return;
    }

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
    if (release) { try { release(); } catch { /* ignore */ } }
  }
}

try { main(); } catch (e) {
  try { process.stderr.write(`context-land-gate error (fail-open): ${e.message}\n`); } catch { /* ignore */ }
}
process.exit(0);
