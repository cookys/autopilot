'use strict';

// Five capacity readings from one floor document, one fleet-tasks document and one
// quota document. Pure: no fleet process, no files. A missing or non-integer field
// degrades that quantity (missing or null). It never counts open tasks or local
// children as S_dispatchable.
//
// Contract: project/plans/2026-12-04-adaptive-capacity.md §2.

const { claudeFiveHour, claudeSevenDay } = require('./pool-mech-route');

const SIX_H_MS = 6 * 60 * 60 * 1000;
const HEADROOM_LT = 85;

function isInt(n) {
  return typeof n === 'number' && Number.isInteger(n);
}

function taskRows(tasksJson) {
  if (Array.isArray(tasksJson)) return tasksJson;
  if (tasksJson && Array.isArray(tasksJson.tasks)) return tasksJson.tasks;
  return null;
}

function floorSeats(floor) {
  if (!floor || !Array.isArray(floor.couriers)) return null;
  const seats = [];
  for (const courier of floor.couriers) {
    if (!courier || !Array.isArray(courier.seats)) return null;
    for (const seat of courier.seats) {
      if (seat && typeof seat === 'object') seats.push(seat);
    }
  }
  return seats;
}

function indexTasks(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = row.task_id || row.id;
    if (typeof id === 'string' && id) map.set(id, row);
  }
  return map;
}

function waitKind(task) {
  if (!task || typeof task !== 'object') return undefined;
  if (task.waiting_on && typeof task.waiting_on === 'object' && typeof task.waiting_on.kind === 'string') {
    return task.waiting_on.kind;
  }
  if (typeof task.wait_kind === 'string') return task.wait_kind;
  return undefined;
}

function createdAtPresent(task) {
  return task && task.created_at != null && task.created_at !== '';
}

// Nearest rank, ceiling: index = ceil(0.9 * n) - 1.
function p90(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.ceil(0.9 * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

function pHead(quotaRows, pool, sDispatchable) {
  const rows = Array.isArray(quotaRows) ? quotaRows : [];
  const five = claudeFiveHour(rows, pool);
  const seven = claudeSevenDay(rows, pool);
  const headroom = typeof five === 'number' && typeof seven === 'number'
    && five < HEADROOM_LT && seven < HEADROOM_LT;
  const slots = headroom && isInt(sDispatchable) ? sDispatchable : 0;
  return { five_hour_pct: five, seven_day_pct: seven, headroom, slots };
}

function inWindow(ts, now) {
  return isInt(ts) && isInt(now) && ts <= now && now - ts <= SIX_H_MS && now - ts >= 0;
}

function fNet(rows, seatName, now) {
  let done = 0;
  let arrived = 0;
  for (const row of rows) {
    if (!row || row.assignee !== seatName) continue;
    if (!createdAtPresent(row)) continue;
    for (const f of ['done_at_ms', 'first_progress_at']) {
      if (!(f in row) || (row[f] !== null && !isInt(row[f]))) return null;
    }
    if (inWindow(row.done_at_ms, now)) done += 1;
    if (inWindow(row.first_progress_at, now)) arrived += 1;
  }
  return done - arrived;
}

function measureSeat(seat, tasksById, taskRowsAll, quotaRows, pool, now) {
  const name = typeof seat.seat === 'string' ? seat.seat : null;
  const productive = seat.productive;
  const aEff = isInt(productive) ? productive : 'missing';
  const startable = seat.startable_tasks;
  let sDispatchable = 'missing';
  let qAge = null;
  let fanInReady = false;
  const dispatchableIds = [];

  if (Array.isArray(startable)) {
    let count = 0;
    let dispatchableMissing = false;
    let waitKindMissing = false;
    const byKind = new Map();
    const badKinds = new Set();
    for (const item of startable) {
      if (!item || typeof item.task_id !== 'string') continue;
      const task = tasksById.get(item.task_id);
      const capped = item.budget_capped === true;
      const flag = task ? task.dispatchable : undefined;
      if (!capped) {
        if (flag !== true && flag !== false) dispatchableMissing = true;
        else if (flag === true) {
          count += 1;
          dispatchableIds.push(item.task_id);
        }
      }
      const kind = waitKind(task);
      if (kind === undefined) {
        waitKindMissing = true;
      } else {
        if (!byKind.has(kind)) byKind.set(kind, []);
        if (task && createdAtPresent(task)) {
          if (isInt(task.queue_ms)) byKind.get(kind).push(task.queue_ms);
          else badKinds.add(kind);
        }
      }
    }
    sDispatchable = dispatchableMissing ? null : count;
    fanInReady = dispatchableIds.length === 0
      || dispatchableIds.every((id) => isInt(tasksById.get(id).fan_in));
    if (waitKindMissing) qAge = null;
    else {
      qAge = {};
      for (const [kind, samples] of byKind) qAge[kind] = badKinds.has(kind) ? null : p90(samples);
    }
  }

  const head = pHead(quotaRows, pool, isInt(sDispatchable) ? sDispatchable : null);
  const skipped = seat.stale === true ? 'stale' : (seat.capped === 'budget' ? 'budget' : null);
  const integers = isInt(sDispatchable) && isInt(aEff);
  const degraded = sDispatchable === null || qAge === null || !fanInReady;
  const wantFill = integers && !degraded && sDispatchable > aEff && head.headroom && !skipped;
  const advice = wantFill ? 'fill' : 'none';

  return {
    seat: name,
    S_dispatchable: sDispatchable,
    A_eff: aEff,
    F_net: name ? fNet(taskRowsAll, name, now) : null,
    Q_age: qAge,
    P_head: head,
    advice,
    skipped,
    cross_check: {
      subagents: isInt(seat.subagents) ? seat.subagents : null,
      jobs: isInt(seat.jobs) ? seat.jobs : null,
    },
  };
}

// Returns { ok:true, seats } or { ok:false, code:'read_failed' }.
function computeMetrics({ floor, tasks, quota, pool, now }) {
  const seats = floorSeats(floor);
  const rows = taskRows(tasks);
  if (!seats || !rows || !Array.isArray(quota)) return { ok: false, code: 'read_failed' };
  const byId = indexTasks(rows);
  const nowMs = isInt(now) ? now : Date.now();
  return {
    ok: true,
    seats: seats.map((seat) => measureSeat(seat, byId, rows, quota, pool || null, nowMs)),
  };
}

module.exports = { computeMetrics, p90, isInt };
