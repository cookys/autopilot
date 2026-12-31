#!/usr/bin/env node
'use strict';

/**
 * plan-to-tasks.js — materialize a frozen plan's phases:v1 table into fleet child tasks.
 *
 * Usage:
 *   node scripts/plan-to-tasks.js --receipt <freeze-receipt.json> [--repo <dir>]
 *   --repo: read the receipt commit from that git repo instead of cwd.
 *   --open-on-start: preview missing deliverables whose title contains [started].
 *   --open-on-start --apply: dispatch those deliverables; dependencies need existing tasks.
 *   --coverage reports unstarted_with_tasks (non-cancelled, distinct phases).
 *   PLAN_TO_TASKS_ASSIGNEE_MAP="P1=addr,P2=addr": per-phase executor override.
 *
 * Pre-checks (exit 1 on failure, zero fleet mutations):
 *   1. Receipt JSON has commit, path, sha256, verdict === 'READY' || verdict === 'adjudicated'
 *   2. `git show <commit>:<path>` bytes sha256 === receipt.sha256
 *   3. `check-plan-phases.js` lint passes
 *
 * Deliverables-only: a phase row whose acceptance_cmd is "-" or empty is not an independently
 * verifiable deliverable and gets no task of its own. It is folded into its host: the first
 * phase in topological order that depends on it (directly or transitively) and has its own
 * acceptance_cmd. The host task's body lists the folded ids on an `Includes: ` line, and its
 * Title line joins the folded titles with " + "; the host also queues after the folded phases'
 * dependencies (deduplicated, minus the host's own id and the folded ids). A phase without
 * acceptance and without a dependent deliverable gets no task and prints
 * "plan-to-tasks: phase <id> has no acceptance and no dependent deliverable; folded into nothing"
 * to stderr (exit codes unchanged).
 *
 * Exit codes:
 *   0 — every acceptance-holding phase has a fleet child task; folded phases are covered by their host's Includes line
 *   1 — verification failed, fleet error, or an acceptance-holding phase/task mismatch
 *   2 — missing --receipt or invalid CLI arguments
 *
 * Node >= 20.10, built-ins only.
 * Fleet binary: PLAN_TO_TASKS_FLEET_BIN (default: `fleet`).
 * PLAN_TO_TASKS_ASSIGNEE (required): address that executes phases; PLAN_TO_TASKS_PARENT (optional): parent task id.
 * Run-record (PM ruling 01MB00HT0CS4ETQY28QCA86QNG, stopgap B): when a parent is set (--parent or
 * PLAN_TO_TASKS_PARENT), every phase that would have been dispatched is instead recorded on that
 * ORIGINAL task with ONE `fleet task progress <parent> running "[run-record] ..."` record — no child
 * task is opened, and a failed progress write throws (no child fallback). Only when no parent is set
 * are child tasks dispatched (one reason line on stderr).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { lintPlanPhases } = require('./check-plan-phases');

const FLEET_TIMEOUT_MS = 30000;
const SYNC_COMMENT_MAX_BYTES = 3500;

function usage() {
  process.stderr.write(
    'Usage: node scripts/plan-to-tasks.js --receipt <freeze-receipt.json> [--repo <dir>] [--parent <id>] [--sync | --coverage | --open-on-start [--apply]] [--bind <phase>=<task id>]...\n'
  );
}

function parseArgs(argv) {
  let receiptPath = null;
  let repoDir = null;
  let parentId = null;
  let sync = false;
  let coverage = false;
  let openOnStart = false;
  let apply = false;
  const binds = new Map();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    }
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--open-on-start') {
      openOnStart = true;
    } else if (arg === '--sync') {
      sync = true;
    } else if (arg === '--coverage') {
      coverage = true;
    } else if (arg === '--bind' || arg.startsWith('--bind=')) {
      const v = arg === '--bind' ? argv[++i] : arg.slice('--bind='.length);
      const m = /^([^=\s]+)=([0-9A-HJKMNP-TV-Z]{26})$/.exec(v || '');
      if (!m) {
        process.stderr.write('plan-to-tasks: --bind needs <phase>=<26-char task id>\n');
        process.exit(2);
      }
      if (!binds.has(m[1])) binds.set(m[1], new Set());
      binds.get(m[1]).add(m[2]);
    } else if (arg === '--receipt') {
      if (i + 1 >= argv.length) {
        usage();
        process.exit(2);
      }
      receiptPath = argv[++i];
    } else if (arg.startsWith('--receipt=')) {
      receiptPath = arg.slice('--receipt='.length);
    } else if (arg === '--repo') {
      if (i + 1 >= argv.length) {
        usage();
        process.exit(2);
      }
      repoDir = argv[++i];
    } else if (arg.startsWith('--repo=')) {
      repoDir = arg.slice('--repo='.length);
    } else if (arg === '--parent') {
      if (i + 1 >= argv.length) {
        usage();
        process.exit(2);
      }
      parentId = argv[++i];
    } else if (arg.startsWith('--parent=')) {
      parentId = arg.slice('--parent='.length);
    } else {
      process.stderr.write(`plan-to-tasks: unknown argument: ${arg}\n`);
      usage();
      process.exit(2);
    }
  }
  if (!receiptPath) {
    process.stderr.write('plan-to-tasks: --receipt is required\n');
    usage();
    process.exit(2);
  }
  if (apply && !openOnStart) {
    process.stderr.write('plan-to-tasks: --apply requires --open-on-start\n');
    process.exit(2);
  }
  if ((sync && coverage) || (openOnStart && (sync || coverage))) {
    process.stderr.write('plan-to-tasks: --sync and --coverage are mutually exclusive\n');
    usage();
    process.exit(2);
  }
  return { receiptPath, repoDir, parentId, sync, coverage, openOnStart, apply, binds };
}

function parsePhasesTable(markdown) {
  const startMatch = markdown.match(/^<!--\s*phases:v1\s*-->[ \t]*$/m);
  if (!startMatch) return [];
  const startIdx = startMatch.index + startMatch[0].length;
  const endRe = /<!--\s*\/phases\s*-->/g;
  endRe.lastIndex = startIdx;
  const endMatch = endRe.exec(markdown);
  if (!endMatch) return [];

  const lines = markdown
    .slice(startIdx, endMatch.index)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const phases = [];
  for (let i = 2; i < lines.length; i++) {
    const trimmed = lines[i];
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue;
    const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim());
    if (cells.length < 6) continue;
    const [id, size, dependsOn, acceptanceCmd, needsLook, title] = cells;
    const deps = dependsOn === '-'
      ? []
      : dependsOn.split(',').map((d) => d.trim()).filter(Boolean);
    phases.push({
      id,
      size,
      deps,
      acceptanceCmd,
      needsLook,
      title,
      order: i - 2,
    });
  }
  return phases;
}

function topoSort(phases) {
  const byId = new Map(phases.map((p) => [p.id, p]));
  const inDegree = new Map(phases.map((p) => [p.id, p.deps.length]));
  const dependents = new Map(phases.map((p) => [p.id, []]));
  for (const p of phases) {
    for (const dep of p.deps) {
      if (dependents.has(dep)) dependents.get(dep).push(p.id);
    }
  }

  const ready = phases
    .filter((p) => inDegree.get(p.id) === 0)
    .sort((a, b) => a.order - b.order);
  const sorted = [];

  while (ready.length > 0) {
    const curr = ready.shift();
    sorted.push(curr);
    for (const depId of dependents.get(curr.id)) {
      inDegree.set(depId, inDegree.get(depId) - 1);
      if (inDegree.get(depId) === 0) {
        ready.push(byId.get(depId));
        ready.sort((a, b) => a.order - b.order);
      }
    }
  }

  if (sorted.length !== phases.length) {
    throw new Error('cycle detected in phases:v1 table');
  }
  return sorted;
}

// A frozen phase is started only when explicitly marked in its title.
function isStarted(phase) {
  return /\[started\]/i.test(phase.title);
}

function hasAcceptance(phase) {
  const cmd = String(phase.acceptanceCmd || '').trim();
  return cmd !== '-' && cmd !== '';
}

/**
 * Fold acceptance-less phases into hosts (deliverables-only policy).
 * A host is the first phase in topological order that transitively depends on the folded phase
 * and has its own acceptance_cmd. Returns { hostFor, foldedInto, orphans }.
 *   hostFor: host id -> [folded phase ids]
 *   foldedInto: folded phase id -> host id
 *   orphans: [phase ids] with no acceptance and no dependent deliverable
 */
function computeFolding(phases) {
  const byId = new Map(phases.map((p) => [p.id, p]));
  const transitiveDeps = new Map(phases.map((p) => [p.id, new Set()]));
  for (const p of phases) {
    const acc = transitiveDeps.get(p.id);
    for (const dep of p.deps) {
      acc.add(dep);
      for (const up of transitiveDeps.get(dep) || []) acc.add(up);
    }
  }
  const hostFor = new Map();
  const foldedInto = new Map();
  const orphans = [];
  for (const p of phases) {
    if (hasAcceptance(p)) continue;
    let host = null;
    for (const cand of phases) {
      if (cand.id === p.id || !hasAcceptance(cand)) continue;
      if ((transitiveDeps.get(cand.id) || new Set()).has(p.id)) {
        host = cand;
        break;
      }
    }
    if (!host) {
      orphans.push(p.id);
      continue;
    }
    foldedInto.set(p.id, host.id);
    if (!hostFor.has(host.id)) hostFor.set(host.id, []);
    hostFor.get(host.id).push(p.id);
  }
  return { hostFor, foldedInto, orphans };
}

function runFleet(fleetBin, args) {
  const res = spawnSync(fleetBin, args, {
    encoding: 'utf8',
    timeout: FLEET_TIMEOUT_MS,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`fleet ${args[0] || ''} failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || '').trim();
    throw new Error(`fleet ${args.join(' ')} exited ${res.status}${msg ? `: ${msg}` : ''}`);
  }
  return res.stdout || '';
}

function extractPhaseMarkers(task, planPath) {
  // An `Includes: ` line only reads as a phase marker on a task that already carries the Plan: line;
  // a bare Includes line in unrelated prose must not claim a phase.
  // The marker may sit in the title/body or in any task comment (a phase task filed without one gets it as a comment).
  const text = [String(task.title || ''), String(task.body || ''), ...(Array.isArray(task.comments) ? task.comments.map((c) => String((c && c.text) || '')) : [])].join('\n');
  // Identity is the plan path; any @<sha> (or none) matches, so tasks filed before a plan commit still count.
  const prefix = new RegExp(`^(?:--tag\\s+\\S+\\s+)?Plan: ${planPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:@[0-9a-f]{7,40})? Phase: `);
  const includesRe = /^Includes:\s*/;
  const ids = [];
  let sawPlanLine = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    let rest = null;
    const match = line.match(prefix);
    if (match) {
      sawPlanLine = true;
      rest = line.slice(match[0].length);
    } else {
      const inc = line.match(includesRe);
      if (inc && sawPlanLine) rest = line.slice(inc[0].length);
    }
    if (rest !== null) {
      for (const token of rest.split(',')) {
        const id = token.trim().split(/\s+/)[0];
        if (id && !ids.includes(id)) ids.push(id);
      }
    }
  }
  return ids;
}

function classifyTaskStatus(tasksForPhase) {
  if (tasksForPhase.length === 0) return 'untracked';
  const statuses = tasksForPhase.map((t) => String(t.status || t.state || '').toLowerCase());
  if (statuses.every((s) => s === 'done' || s === 'closed' || s === 'completed')) return 'done';
  if (statuses.some((s) => s === 'in_progress' || s === 'running' || s === 'active' || s === 'claimed')) {
    return 'in_progress';
  }
  return 'pending';
}

function parseTaskList(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.tasks)) return parsed.tasks;
  return [];
}

function parseCreatedTaskId(raw) {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('fleet dispatch returned empty output');
  const m = trimmed.match(/\b[0-9A-HJKMNP-TV-Z]{26}\b/) || trimmed.match(/\bT-\d+\b/);
  if (!m) throw new Error(`fleet dispatch output has no task id: ${trimmed.slice(0, 120)}`);
  return m[0];
}

function main() {
  const { receiptPath, repoDir, parentId: cliParentId, sync, coverage, openOnStart, apply, binds } = parseArgs(process.argv.slice(2));

  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  } catch (err) {
    process.stderr.write(`plan-to-tasks: cannot read receipt "${receiptPath}": ${err.message}\n`);
    process.exit(1);
  }

  if (!receipt || !receipt.commit || !receipt.path || !receipt.sha256 || !receipt.verdict) {
    process.stderr.write('plan-to-tasks: receipt missing required fields (commit, path, sha256, verdict)\n');
    process.exit(1);
  }

  if (receipt.verdict !== 'READY' && receipt.verdict !== 'adjudicated') {
    process.stderr.write(`plan-to-tasks: receipt verdict is "${receipt.verdict}", expected "READY" or "adjudicated"\n`);
    process.exit(1);
  }

  const gitRes = spawnSync('git', [...(repoDir ? ['-C', repoDir] : []), 'show', `${receipt.commit}:${receipt.path}`], {
    encoding: null,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 15000,
  });
  if (gitRes.error || gitRes.status !== 0) {
    const errText = gitRes.error ? gitRes.error.message : (gitRes.stderr || '').toString('utf8').trim();
    process.stderr.write(`plan-to-tasks: git show ${receipt.commit}:${receipt.path} failed: ${errText}\n`);
    process.exit(1);
  }

  const planBytes = gitRes.stdout;
  const actualSha = crypto.createHash('sha256').update(planBytes).digest('hex');
  if (actualSha !== receipt.sha256) {
    process.stderr.write(
      `plan-to-tasks: sha256 mismatch for ${receipt.commit}:${receipt.path} (expected ${receipt.sha256}, got ${actualSha})\n`
    );
    process.exit(1);
  }

  const planText = planBytes.toString('utf8');
  const lintErrors = lintPlanPhases(planText);
  if (lintErrors.length > 0) {
    for (const err of lintErrors) {
      process.stderr.write(`${err}\n`);
    }
    process.exit(1);
  }

  const phases = topoSort(parsePhasesTable(planText));
  const frozenIds = new Set(phases.map((p) => p.id));
  const fleetBin = process.env.PLAN_TO_TASKS_FLEET_BIN || 'fleet';
  const parentId = cliParentId || process.env.PLAN_TO_TASKS_PARENT || '';

  if (sync || coverage || (openOnStart && !apply)) {
    if (sync && !parentId) {
      process.stderr.write('plan-to-tasks: --sync requires --parent <id> or PLAN_TO_TASKS_PARENT\n');
      process.exit(2);
    }
    try {
      const existingTasks = parseTaskList(runFleet(fleetBin, ['tasks', '--all', '--json']));
      const phaseToTasks = new Map(phases.map((p) => [p.id, []]));

      for (const task of existingTasks) {
        // a cancelled duplicate must not claim a phase (same-title tasks were mis-attached)
        if (['cancelled', 'canceled'].includes(String(task.status || task.state || '').toLowerCase())) continue;
        const tid = String(task.task_id || task.id);
        // --bind <phase>=<task id>: explicit binding for tasks dispatched without a Plan/Phase line; skips the parent filter
        const bound = [...binds].filter(([, ids]) => ids.has(tid)).map(([p]) => p);
        for (const phaseId of bound) {
          if (!frozenIds.has(phaseId)) throw new Error(`--bind names unknown phase "${phaseId}"`);
          phaseToTasks.get(phaseId).push(task);
        }
        // no parent filter here: the marker names the plan path, so a phase task filed under a sub-parent still counts
        const matchedIds = extractPhaseMarkers(task, receipt.path);
        for (const phaseId of matchedIds) {
          if (phaseToTasks.has(phaseId) && !bound.includes(phaseId)) {
            phaseToTasks.get(phaseId).push(task);
          }
        }
      }

      if (openOnStart) {
        const rows = phases.map((p) => ({ id: p.id, title: p.title,
          action: !hasAcceptance(p) || !isStarted(p) ? 'skip' :
            phaseToTasks.get(p.id).length ? 'already_open' : 'open' }));
        process.stdout.write(JSON.stringify({ ok: true, mode: 'open-on-start', dry_run: true, phases: rows }) + '\n');
        return;
      }

      if (coverage) {
        const phaseRows = phases.map((p) => {
          const matched = phaseToTasks.get(p.id) || [];
          const taskIds = matched.map((t) => String(t.task_id || t.id));
          return {
            id: p.id,
            title: p.title,
            covered: taskIds.length > 0,
            task_ids: taskIds,
          };
        });
        const gaps = phaseRows.filter((r) => !r.covered).length;
        const covered = phaseRows.length - gaps;
        process.stdout.write(
          JSON.stringify({
            ok: gaps === 0,
            mode: 'coverage',
            total: phaseRows.length,
            covered,
            gaps,
            unstarted_with_tasks: phases.filter((p) => !isStarted(p) && phaseToTasks.get(p.id).length > 0).length,
            phases: phaseRows,
          }) + '\n'
        );
        process.exit(gaps === 0 ? 0 : 1);
      }

      // --sync mode: build plan-sync:v1 snapshot, write to parent task, list dispatchable only (no auto-dispatch, no --queue)
      // A folded phase (no acceptance) has no task of its own: it inherits its host's task_ids.
      const { foldedInto: syncFoldedInto } = computeFolding(phases);
      const hostTaskIds = (hostId) => (phaseToTasks.get(hostId) || []).map((t) => String(t.task_id || t.id));
      const phaseEntries = phases.map((p) => {
        const matched = phaseToTasks.get(p.id) || [];
        const foldedHost = hasAcceptance(p) ? null : syncFoldedInto.get(p.id);
        const taskIds = foldedHost ? hostTaskIds(foldedHost) : matched.map((t) => String(t.task_id || t.id));
        return {
          id: p.id,
          size: p.size,
          depends_on: p.deps,
          needs_look: String(p.needsLook).toLowerCase() === 'yes',
          title: p.title,
          task_ids: taskIds,
          status: classifyTaskStatus(foldedHost ? (phaseToTasks.get(foldedHost) || []) : matched),
        };
      });
      const statusById = new Map(phaseEntries.map((e) => [e.id, e.status]));
      const untracked = phaseEntries.filter((e) => e.task_ids.length === 0).map((e) => e.id);
      const dispatchable = phaseEntries
        .filter((e) => e.task_ids.length === 0 && e.depends_on.every((d) => statusById.get(d) === 'done'))
        .map((e) => e.id);

      const snapshot = {
        schema: 'plan-sync:v1',
        plan_path: receipt.path,
        parent_task_id: parentId,
        synced_at: new Date().toISOString(),
        phases: phaseEntries,
        untracked,
        dispatchable,
      };
      // fleet refuses a comment over its length cap (comment_too_long): a 12-phase plan with full titles was 4.1 KB. Titles are display-only here, so clip them, then drop them.
      let body = JSON.stringify(snapshot);
      if (Buffer.byteLength(body) > SYNC_COMMENT_MAX_BYTES) {
        const clipped = { ...snapshot, phases: snapshot.phases.map((e) => ({ ...e, title: Array.from(e.title).slice(0, 20).join('') })) };
        body = JSON.stringify(clipped);
        if (Buffer.byteLength(body) > SYNC_COMMENT_MAX_BYTES) {
          body = JSON.stringify({ ...snapshot, phases: snapshot.phases.map(({ title, ...rest }) => rest) });
        }
      }
      runFleet(fleetBin, ['task', 'comment', parentId, body]);
      process.stdout.write(JSON.stringify({ ok: true, mode: 'sync', ...snapshot }) + '\n');
      process.exit(0);
    } catch (err) {
      process.stderr.write(`plan-to-tasks: ${err.message}\n`);
      process.exit(1);
    }
  }

  const assignee = process.env.PLAN_TO_TASKS_ASSIGNEE || process.env.AUTOPILOT_FLEET_ADDRESS || '';
  if (!assignee) {
    process.stderr.write('plan-to-tasks: set PLAN_TO_TASKS_ASSIGNEE (fleet address that executes the phases)\n');
    process.exit(2);
  }

  // PLAN_TO_TASKS_ASSIGNEE_MAP="P1=addr,P2=addr": per-phase executors; unlisted phases use PLAN_TO_TASKS_ASSIGNEE.
  const assigneeMap = new Map();
  for (const pair of (process.env.PLAN_TO_TASKS_ASSIGNEE_MAP || '').split(',')) {
    const [k, v] = pair.split('=').map((x) => (x || '').trim());
    if (!k || !v) continue;
    if (!frozenIds.has(k)) {
      process.stderr.write(`plan-to-tasks: PLAN_TO_TASKS_ASSIGNEE_MAP names unknown phase "${k}"\n`);
      process.exit(2);
    }
    assigneeMap.set(k, v);
  }
  const assigneeFor = (id) => assigneeMap.get(id) || assignee;

  try {
    const lockName = `plan-to-tasks-${receipt.sha256.slice(0, 16)}`;
    runFleet(fleetBin, ['lock', 'acquire', lockName, '--ttl', '10m']);
    process.on('exit', () => {
      spawnSync(fleetBin, ['lock', 'release', lockName], { stdio: 'ignore', timeout: FLEET_TIMEOUT_MS });
    });

    const existingTasks = parseTaskList(runFleet(fleetBin, ['tasks', '--all', '--json']));
    const phaseToTaskId = new Map();
    const unknownPhases = [];

    for (const task of existingTasks) {
      if (openOnStart && ['cancelled', 'canceled'].includes(String(task.status || task.state || '').toLowerCase())) continue;
      if (parentId && String(task.parent_task_id || task.parent_id || '') !== parentId) continue;
      const phaseIds = extractPhaseMarkers(task, receipt.path);
      for (const phaseId of phaseIds) {
        if (!frozenIds.has(phaseId)) {
          unknownPhases.push(phaseId);
        } else if (!phaseToTaskId.has(phaseId)) {
          phaseToTaskId.set(phaseId, String(task.task_id || task.id));
        }
      }
    }

    if (unknownPhases.length > 0) {
      process.stderr.write(
        `plan-to-tasks: existing tasks contain unknown Phase(s): ${unknownPhases.join(', ')}\n`
      );
      process.exit(1);
    }

    const { hostFor, foldedInto, orphans } = computeFolding(phases);
    const byIdMap = new Map(phases.map((p) => [p.id, p]));
    for (const orphanId of orphans) {
      process.stderr.write(`plan-to-tasks: phase ${orphanId} has no acceptance and no dependent deliverable; folded into nothing\n`);
    }

    let announcedNoParent = false; // the no-original-task reason line prints once per run, on the first dispatch
    for (const phase of phases) {
      if (openOnStart && !isStarted(phase)) continue;
      if (!hasAcceptance(phase)) continue; // folded into its host (or into nothing); never gets its own task
      if (phaseToTaskId.has(phase.id)) continue;

      const folded = hostFor.get(phase.id) || [];
      const foldedIds = folded.map((id) => byIdMap.get(id).id);

      if (parentId) {
        // Run-record on the original task (PM ruling 01MB00HT0CS4ETQY28QCA86QNG, stopgap B): ONE
        // task_progress per phase, never a child task. A failed write throws (record-only path) —
        // no dispatch fallback.
        const note = `[run-record] engine=plan-to-tasks run=${phase.id} result=phase_recorded commit=- phase=${phase.id}`;
        runFleet(fleetBin, ['task', 'progress', parentId, 'running', note]);
        process.stderr.write(`run-record: wrote task_progress on original task ${parentId}; no child task opened (phase ${phase.id})\n`);
        phaseToTaskId.set(phase.id, parentId);
        // Folded phases ride on the original task id (same as the dispatch path's host task ids).
        for (const foldedId of foldedIds) phaseToTaskId.set(foldedId, parentId);
        continue;
      }
      if (!announcedNoParent) {
        announcedNoParent = true;
        process.stderr.write('run-record: no original task found (--parent / PLAN_TO_TASKS_PARENT unset); opening new tasks\n');
      }

      const title = [phase.title, ...folded.map((id) => byIdMap.get(id).title)].join(' + ');

      const bodyLines = [
        `Plan: ${receipt.path}@${receipt.commit.slice(0, 12)} Phase: ${phase.id}`,
        `Role: implementer | Size: ${phase.size} | Needs-Look: ${phase.needsLook}`,
        `Title: ${title}`,
        `Acceptance: ${phase.acceptanceCmd}`,
      ];
      if (foldedIds.length > 0) {
        bodyLines.splice(3, 0, `Includes: ${foldedIds.join(', ')}`);
      }
      // No line may start with a receipt key: finish-triage reads the first line-start match.
      bodyLines.push('Report (each on its own line, or the receipt is incomplete): "Target: host or env" ; "Tests: count" ; "Pinned: host sha16" or "Pin: not-needed reason of 20+ chars"');

      // A folded phase's dependencies are taken over by its host: dedup, minus the host's own id and the folded ids.
      const excluded = new Set([phase.id, ...foldedIds]);
      const queueDeps = [];
      for (const dep of [...phase.deps, ...folded.flatMap((id) => byIdMap.get(id).deps)]) {
        if (!excluded.has(dep) && !queueDeps.includes(dep)) queueDeps.push(dep);
      }

      // No --parent here: this path runs only when no original task exists (the record branch above
      // owns the parentId case), so the dispatch opens plain new tasks.
      const args = ['dispatch', assigneeFor(phase.id), '--size', phase.size];
      if (queueDeps.length > 0) {
        args.push('--queue');
        for (const dep of queueDeps) {
          // A dependency on a folded phase resolves to its host's task (the host may predate this run).
          const depTaskId = phaseToTaskId.get(dep) || phaseToTaskId.get(foldedInto.get(dep));
          if (!depTaskId) {
            throw new Error(`missing task id for dependency ${dep} of ${phase.id}`);
          }
          args.push('--after', depTaskId);
        }
      }
      args.push(bodyLines.join('\n'));

      const createdOut = runFleet(fleetBin, args);
      const createdId = parseCreatedTaskId(createdOut);
      phaseToTaskId.set(phase.id, createdId);
      // Folded phases ride on the host's task ids (same for --sync status later).
      for (const foldedId of foldedIds) phaseToTaskId.set(foldedId, createdId);
    }

    const missing = phases.filter((p) => hasAcceptance(p) && (!openOnStart || isStarted(p)) && !phaseToTaskId.has(p.id)).map((p) => p.id);
    if (missing.length > 0) {
      process.stderr.write(`plan-to-tasks: missing Phase(s) after creation: ${missing.join(', ')}\n`);
      process.exit(1);
    }

    process.stdout.write(
      JSON.stringify({ ok: true, count: phaseToTaskId.size, tasks: Object.fromEntries(phaseToTaskId) }) + '\n'
    );
  } catch (err) {
    process.stderr.write(`plan-to-tasks: ${err.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parsePhasesTable,
  parseTaskList,
  extractPhaseMarkers,
  hasAcceptance,
  computeFolding,
};
