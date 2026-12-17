#!/usr/bin/env node
'use strict';
// Resident intake snapshot (plan 2026-12-16 deliverable 1).
// Reads one seat's open tickets, pins run id + ticket id + version, sorts the four
// buckets, and builds read-only model inputs that already contain program evidence.
// Implement tickets are confirmed a3b and only then handed to dispatch-ticket.
// A missing commit, unreadable live version, unre-readable revision, or non-a3b
// route is an exception: never success, and never a dispatch.

const crypto = require('crypto');
const fs = require('fs');
const { spawnSync } = require('child_process');

const RANKS = {
  awaiting_receipt: 0,
  merged_unwritten: 1,
  dispatched_readback: 2,
  startable: 3,
};

const MODEL_INSTRUCTION =
  'Judge each done_when item only from the evidence object in this input. Do not invent evidence, commits, versions, sources, or times. A gap is not a pass.';

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function doneWhenTexts(ticket) {
  const direct = ticket.done_when;
  if (Array.isArray(direct) && direct.every((x) => typeof x === 'string')) return direct;
  const items = ticket.done_when_items;
  if (Array.isArray(items)) {
    const texts = [];
    for (const it of items) {
      if (typeof it === 'string') texts.push(it);
      else if (it && typeof it.text === 'string') texts.push(it.text);
      else return null;
    }
    return texts;
  }
  if (direct && typeof direct === 'object' && Array.isArray(direct.items)) {
    const texts = [];
    for (const it of direct.items) {
      if (typeof it === 'string') texts.push(it);
      else if (it && typeof it.text === 'string') texts.push(it.text);
      else return null;
    }
    return texts;
  }
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) return null;
  return null;
}

function classify(ticket) {
  const flags = [];
  if (ticket.awaiting_receipt === true) flags.push('awaiting_receipt');
  if (ticket.merged === true && ticket.writeback === 'pending') flags.push('merged_unwritten');
  if (ticket.dispatched === true && ticket.readback === 'pending') flags.push('dispatched_readback');
  if (ticket.startable === true) flags.push('startable');
  if (flags.length !== 1) return { ok: false, reason: 'status_undecidable' };
  const bucket = flags[0];
  return { ok: true, bucket, rank: RANKS[bucket] };
}

function versionOf(ticket) {
  if (Object.prototype.hasOwnProperty.call(ticket, 'revision') && ticket.revision != null && ticket.revision !== '') {
    if (typeof ticket.revision !== 'string' || ticket.revision_reread !== ticket.revision) {
      return { ok: false, reason: 'version_unreadable' };
    }
    return { ok: true, version: ticket.revision, version_kind: 'revision' };
  }
  const body = typeof ticket.body === 'string' ? ticket.body : null;
  const texts = doneWhenTexts(ticket);
  if (body == null || texts == null) return { ok: false, reason: 'version_unreadable' };
  const canonical = JSON.stringify({ body, done_when: texts });
  return { ok: true, version: sha256(canonical), version_kind: 'digest' };
}

function leg(obj, idKey) {
  if (!obj || typeof obj !== 'object') return null;
  const source = obj.source;
  const at = obj.at;
  const id = obj[idKey];
  if (typeof source !== 'string' || source.length === 0) return null;
  if (typeof at !== 'string' || at.length === 0) return null;
  if (idKey === 'ids') {
    if (!Array.isArray(id) || id.length === 0 || id.some((x) => typeof x !== 'string' || x.length === 0)) return null;
    return { source, at, ids: id.slice() };
  }
  if (typeof id !== 'string' || id.length === 0) return null;
  return { source, at, id };
}

function evidenceOf(ticket) {
  const raw = ticket.evidence && typeof ticket.evidence === 'object' ? ticket.evidence : {};
  const gaps = [];
  const ticketLeg = leg(raw.ticket, 'id');
  const commitLeg = leg(raw.commits, 'ids');
  const liveLeg = leg(raw.live, 'id');
  if (!ticketLeg) gaps.push('ticket_unreadable');
  if (!commitLeg) gaps.push('missing_commit');
  if (raw.live && raw.live.readable === false) gaps.push('live_unreadable');
  else if (!liveLeg) gaps.push('live_unreadable');
  return {
    ticket: ticketLeg,
    commits: commitLeg,
    live: liveLeg,
    gaps,
  };
}

function isA3b(route) {
  const blob = [route.runner, route.model, route.agent, route.endpoint].map((x) => (x == null ? '' : String(x))).join('\n');
  return /a3b/i.test(blob);
}

function parseArgs(argv) {
  const out = { seat: '', tickets: '', runId: '', resolve: '', dispatch: '', repoRoot: '', calls: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        process.stderr.write(`resident-intake: missing value for ${a}\n`);
        process.exit(2);
      }
      return argv[++i];
    };
    if (a === '--seat') out.seat = next();
    else if (a === '--tickets') out.tickets = next();
    else if (a === '--run-id') out.runId = next();
    else if (a === '--resolve') out.resolve = next();
    else if (a === '--dispatch') out.dispatch = next();
    else if (a === '--repo-root') out.repoRoot = next();
    else if (a === '--calls') out.calls = next();
    else {
      process.stderr.write(`resident-intake: unknown argument: ${a}\n`);
      process.exit(2);
    }
  }
  if (!out.seat || !out.tickets) {
    process.stderr.write('resident-intake: --seat and --tickets are required\n');
    process.exit(2);
  }
  return out;
}

function loadTickets(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ok: false, reason: 'queue_unreadable' };
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: 'queue_unreadable' };
  return { ok: true, tickets: parsed };
}

function resolveRoute(resolveCmd, taskId) {
  if (!resolveCmd) return { ok: false, reason: 'resolve_failed' };
  const r = spawnSync('bash', [resolveCmd, '--role', 'implementer'], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, RESIDENT_INTAKE_TASK: taskId },
  });
  if (r.status !== 0 || !r.stdout) return { ok: false, reason: 'resolve_failed' };
  try {
    const j = JSON.parse(r.stdout);
    return {
      ok: true,
      route: {
        runner: j.runner == null ? '' : String(j.runner),
        model: j.model == null ? '' : String(j.model),
        agent: j.agent == null ? '' : String(j.agent),
        endpoint: j.endpoint == null ? '' : String(j.endpoint),
      },
    };
  } catch {
    return { ok: false, reason: 'resolve_failed' };
  }
}

function dispatchA3b(dispatchCmd, taskId, repoRoot, callsFile) {
  if (!dispatchCmd) return { ok: false, reason: 'dispatch_unavailable' };
  const args = [dispatchCmd, taskId];
  if (repoRoot) args.push('--repo-root', repoRoot);
  const r = spawnSync('bash', args, {
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      DISPATCH_TICKET_REQUIRE_A3B: '1',
      TICKET_RUN_REQUIRE_A3B: '1',
    },
  });
  if (callsFile) {
    fs.appendFileSync(callsFile, JSON.stringify({ task: taskId, argv: ['bash', dispatchCmd, taskId], status: r.status }) + '\n');
  }
  if (r.status !== 0) return { ok: false, reason: 'dispatch_refused' };
  return { ok: true };
}

function buildSnapshot(tickets, opts) {
  const runId = opts.runId || ('run-' + sha256(opts.seat + '\n' + tickets.map((t) => (t && (t.task_id || t.id)) || '').sort().join('\n')).slice(0, 16));
  const exceptions = [];
  const rows = [];
  for (const ticket of tickets) {
    if (!ticket || typeof ticket !== 'object') {
      exceptions.push({ task_id: '-', reason: 'status_undecidable' });
      continue;
    }
    const taskId = typeof ticket.task_id === 'string' ? ticket.task_id : (typeof ticket.id === 'string' ? ticket.id : '');
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(taskId)) {
      exceptions.push({ task_id: taskId || '-', reason: 'status_undecidable' });
      continue;
    }
    if (ticket.unreadable === true) {
      exceptions.push({ task_id: taskId, reason: 'ticket_unreadable' });
      continue;
    }
    const cls = classify(ticket);
    if (!cls.ok) {
      exceptions.push({ task_id: taskId, reason: cls.reason });
      continue;
    }
    const ver = versionOf(ticket);
    if (!ver.ok) {
      exceptions.push({ task_id: taskId, reason: ver.reason });
      continue;
    }
    const work = ticket.work;
    if (work !== 'readonly' && work !== 'implement') {
      exceptions.push({ task_id: taskId, reason: 'work_undecidable' });
      continue;
    }
    rows.push({
      task_id: taskId,
      version: ver.version,
      version_kind: ver.version_kind,
      class: cls.bucket,
      rank: cls.rank,
      stable_key: taskId,
      work,
      ticket,
    });
  }
  rows.sort((a, b) => a.rank - b.rank || (a.stable_key < b.stable_key ? -1 : a.stable_key > b.stable_key ? 1 : 0));

  const readonlyModelInputs = [];
  const implement = [];
  for (const row of rows) {
    if (row.work === 'readonly') {
      const evidence = evidenceOf(row.ticket);
      const success = evidence.gaps.length === 0;
      const texts = doneWhenTexts(row.ticket) || [];
      readonlyModelInputs.push({
        task_id: row.task_id,
        run_id: runId,
        version: row.version,
        version_kind: row.version_kind,
        instruction: MODEL_INSTRUCTION,
        evidence,
        done_when: texts,
        success,
      });
      if (!success) {
        exceptions.push({ task_id: row.task_id, reason: evidence.gaps[0] });
      }
      continue;
    }
    const resolved = resolveRoute(opts.resolve, row.task_id);
    if (!resolved.ok) {
      exceptions.push({ task_id: row.task_id, reason: resolved.reason });
      implement.push({
        task_id: row.task_id,
        version: row.version,
        via: null,
        dispatched: false,
        success: false,
        reason: resolved.reason,
      });
      continue;
    }
    if (!isA3b(resolved.route)) {
      exceptions.push({ task_id: row.task_id, reason: 'not_a3b' });
      implement.push({
        task_id: row.task_id,
        version: row.version,
        route: resolved.route,
        via: null,
        dispatched: false,
        success: false,
        reason: 'not_a3b',
      });
      continue;
    }
    const dispatched = dispatchA3b(opts.dispatch, row.task_id, opts.repoRoot, opts.calls);
    implement.push({
      task_id: row.task_id,
      version: row.version,
      route: resolved.route,
      via: 'dispatch-ticket',
      ticket_run_required: true,
      dispatched: dispatched.ok,
      success: dispatched.ok,
      reason: dispatched.ok ? null : dispatched.reason,
    });
    if (!dispatched.ok) exceptions.push({ task_id: row.task_id, reason: dispatched.reason });
  }

  const ordered = rows
    .filter((row) => !exceptions.some((e) => e.task_id === row.task_id))
    .map((row) => ({
      task_id: row.task_id,
      run_id: runId,
      version: row.version,
      version_kind: row.version_kind,
      class: row.class,
      rank: row.rank,
      stable_key: row.stable_key,
      work: row.work,
    }));

  return {
    run_id: runId,
    seat: opts.seat,
    ordered,
    exceptions,
    readonly_model_inputs: readonlyModelInputs,
    implement,
  };
}

function main() {
  const args = parseArgs(process.argv);
  const loaded = loadTickets(args.tickets);
  if (!loaded.ok) {
    const runId = args.runId || 'run-unreadable';
    process.stdout.write(JSON.stringify({
      run_id: runId,
      seat: args.seat,
      ordered: [],
      exceptions: [{ task_id: '-', reason: loaded.reason }],
      readonly_model_inputs: [],
      implement: [],
    }) + '\n');
    process.exit(1);
  }
  const snap = buildSnapshot(loaded.tickets, args);
  process.stdout.write(JSON.stringify(snap) + '\n');
  process.exit(0);
}

if (require.main === module) main();

module.exports = { buildSnapshot, isA3b, versionOf, classify, evidenceOf };
