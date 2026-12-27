#!/usr/bin/env node
'use strict';

// wt-registry-closeout.js — the A01/A02 closeout rail's registry client (plan
// project/plans/2026-12-18-wt-registry-a01-a02.md step 5). It is the ONE place the rail talks
// to the hangar worktree registry (H01, `wt-registry.sh`), and it runs through a CLI SEAM:
//
//   AUTOPILOT_WT_REGISTRY_CLI   path to the registry CLI (default: unset = rail disabled)
//
// Contract rules implemented here (plan steps 1/5, error strategy):
//   - Dispatch fail-open: a missing/incompatible CLI, a registry rc of 2/4/22/64, or any other
//     failure NEVER changes the dispatch rc and NEVER deletes anything. Every failure is one
//     stderr line (`wt-registry-closeout: <action> ...`) and a structured `action:"failed"`
//     record on stdout; the worktree stays, the intent stays, a human/reaper repairs.
//   - CAS discipline: every mutation reads the CURRENT record first (`get --id ID --json`) and
//     sends the values it read as --expect-revision/--expect-generation. A stale read or a 22
//     refusal is a failed action, never a blind retry.
//   - Path sentinel: the record's `path` is compared against the rail's worktree path before
//     every mutation; a mismatch (path reused / repointed) fails the action closed.
//   - Retain class never releases: retain --until is the LATER of (now + residue.lease_hours,
//     existing lease); when neither is computable the resource is protect --unknown instead.
//   - Release is only proven-reclaimable: integration evidence (HEAD is an ancestor of the
//     resolved integration ref) must hold AND no live pid may use the worktree; otherwise the
//     closeout retains. Release success is the ONLY thing that may hand off to H09 apply.
//
// Subcommands:
//   closeout   --repo <dir> --run <run-id> [--worktree <path>] [--outcome <o>]
//              [--exit-code <rc>] [--retain-reason <r>] [--lease-until <epoch>]
//              [--integration-ref <ref>] [--registry-cli <path>] [--seat <s>] [--session <id>]
//              [--create-error <text>] [--owner-pid <pid>]
//   recover    --repo <dir> --run <run-id> [--registry-cli <path>] [--seat <s>] [--session <id>] [--force]
//   inventory  [--registry-cli <path>]            # read-only list of registry resources
//
// `--owner-pid` (closeout) is the pid the rail recorded as the registry owner (the dispatch
// shell's $$, what `activate --pid` stored). The release step presents it as `release --pid`
// so the registry's owner check matches; without it the closeout child's own pid would be
// presented and the release refused (rc 22). Absent => the child's own pid (legacy shape).
//
// `recover` is the CLI-recovery entry: it re-runs the closeout for a run whose records still
// carry a `create_or_activate_failed` / owner-dead trace (the persistent-intent retry the plan
// names), and refuses without --force when the owner process is still alive.
//
// Exit codes: 0 always on a processed call (fail-open); 2 on usage error. stdout is one JSON
// line. This module performs NO removal, NO ref change and NO worktree delete: deletion is the
// finalizer's (H09) job, gated on `release_ok`.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCHEMA = 'autopilot.wt-registry-closeout/1';
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isoFromEpoch(seconds) {
  const d = new Date(seconds * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function safeId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]+$/.test(value) && value !== '.' && value !== '..';
}

// The registry id of a dispatch run: the run id itself. The rail's WT_RUN_ID is already
// tr-ed to [A-Za-z0-9._-] (dispatch-hetero.sh), so this is identity, not transformation.
// The plan's id rule adds one restriction the tr cannot express: it must not START with a dot
// (a dotted id is a path-traversal shape, R's validate_id rejects it with 64).
function resourceIdFor(runId) {
  return safeId(runId) && !runId.startsWith('.') ? runId : '';
}

function warn(line) {
  process.stderr.write(`wt-registry-closeout: ${line}\n`);
}

// --- registry CLI seam ------------------------------------------------------------------

function registryCli(explicit) {
  const cli = explicit || process.env.AUTOPILOT_WT_REGISTRY_CLI || '';
  if (!cli) return { ok: false, why: 'registry cli not configured (AUTOPILOT_WT_REGISTRY_CLI unset)' };
  if (!path.isAbsolute(cli)) return { ok: false, why: `registry cli must be an absolute path: ${cli}` };
  if (!fs.existsSync(cli)) return { ok: false, why: `registry cli not found: ${cli}` };
  return { ok: true, cli };
}

// runRegistry: controlled argv array (never a shell string), rc captured, stdout/stderr kept.
// Every non-zero rc is returned as-is; the caller decides (fail-open, never blind retry on 22).
function runRegistry(cli, args, opts = {}) {
  const result = spawnSync(cli, args, {
    encoding: 'utf8',
    timeout: opts.timeout || 20000,
    env: opts.env || process.env,
  });
  // A null status is a spawn failure or a timeout, not a registry verdict: the rc the caller
  // would act on must never be fabricated. status null => rc null, and every consumer treats
  // null as environment failure (fail-open, keep).
  return {
    rc: typeof result.status === 'number' ? result.status : null,
    stdout: (result.stdout || '').trim(),
    stderr: (result.stderr || '').trim(),
    timedOut: Boolean(result.error && /ETIMEDOUT|ESPAWN/.test(String(result.error.code || ''))),
  };
}

function registryVersion(cli) {
  const probe = runRegistry(cli, ['version', '--json']);
  if (probe.rc !== 0) return { ok: false, why: probe.rc == null ? `version probe spawn failed: ${probe.stderr || 'no exit status'}` : `version probe rc=${probe.rc}: ${probe.stderr || probe.stdout}` };
  let doc;
  try { doc = JSON.parse(probe.stdout); } catch { return { ok: false, why: 'version probe output is not JSON' }; }
  if (doc.registry_schema !== 1) return { ok: false, why: `unsupported registry_schema: ${doc.registry_schema}` };
  return { ok: true, schema: doc.registry_schema, cli_version: doc.cli };
}

function registryGet(cli, id) {
  const got = runRegistry(cli, ['get', '--id', id, '--json']);
  if (got.rc !== 0) {
    // rc 22 = no such resource (or CAS-shaped refusal); a null rc is a spawn failure, never a
    // "missing" verdict; anything else is environment/IO.
    return { ok: false, missing: got.rc === 22, rc: got.rc, why: got.stderr || got.stdout || `get rc=${got.rc}` };
  }
  try {
    const rec = JSON.parse(got.stdout);
    if (!rec || typeof rec !== 'object') return { ok: false, missing: false, rc: 0, why: 'get returned a non-object record' };
    return { ok: true, rec };
  } catch {
    return { ok: false, missing: false, rc: 0, why: 'get --json output is not JSON' };
  }
}

// --- git facts (read-only) -----------------------------------------------------------------

function git(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 20000 });
  return { rc: result.status == null ? 1 : result.status, out: (result.stdout || '').trim(), err: (result.stderr || '').trim() };
}

function resolveIntegrationSha(repo, integrationRef) {
  if (!integrationRef) return '';
  const resolved = git(repo, ['rev-parse', '--verify', '--quiet', integrationRef]);
  return resolved.rc === 0 && resolved.out ? resolved.out : '';
}

function headIsAncestor(repo, worktree, integrationSha) {
  if (!worktree || !integrationSha) return false;
  const head = git(worktree, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head.rc !== 0 || !head.out) return false; // no HEAD = unproven, never an ancestor claim
  const merged = git(repo, ['merge-base', '--is-ancestor', head.out, integrationSha]);
  return merged.rc === 0;
}

// livePidsIn: a pid whose /proc/<pid>/cwd resolves inside the worktree. Unreadable /proc
// fails closed (returns null => "unknown", which blocks release).
function livePidsIn(worktree) {
  if (!worktree || !fs.existsSync(worktree)) return [];
  let real;
  try { real = fs.realpathSync(worktree); } catch { return null; }
  const found = [];
  let pids;
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch { return null; }
  for (const pid of pids) {
    let cwd;
    try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { continue; }
    cwd = cwd.replace(/ \(deleted\)$/, '');
    let realCwd;
    try { realCwd = fs.realpathSync(cwd); } catch { continue; }
    if (realCwd === real || realCwd.startsWith(`${real}${path.sep}`)) found.push(Number(pid));
  }
  return found;
}

// The recorded owner's liveness: alive only when the pid exists AND its boot/start ticks still
// match what activate/transfer recorded. Unreadable identity = unknown = NOT proven dead (the
// plan's crash-reaper rule: 身份不明一律保留).
// /proc/<pid>/stat field 22 (1-based) = starttime; the comm field (2) may contain spaces and
// parentheses, so split after the LAST ')' and take the 20th field of the remainder.
function ownerLiveness(rec) {
  const pid = Number(rec && rec.pid);
  if (!Number.isFinite(pid) || pid <= 0) return { state: 'no_pid_recorded' };
  let stat;
  try { stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return { state: 'dead', pid }; }
  const close = stat.lastIndexOf(')');
  if (close === -1) return { state: 'unknown', pid };
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const starttime = fields[19]; // field 22 overall = index 19 after comm
  let curBoot = '';
  try { curBoot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { /* unknown */ }
  if (rec.boot_id && rec.boot_id !== 'unknown' && curBoot && rec.boot_id !== curBoot) {
    return { state: 'dead_other_boot', pid };
  }
  if (rec.pid_start_ticks && rec.pid_start_ticks !== 'unknown' && starttime
      && String(rec.pid_start_ticks) !== String(starttime)) {
    return { state: 'dead_pid_reused', pid };
  }
  return { state: 'alive', pid };
}

// --- lease floor (residue-config.js is the one resolver; a failure degrades to protect) ---
// The child resolves the resolver from __dirname with no shell in between: a spawnSync failure
// here must stay an unreadable floor (null => protect --unknown), never a thrown exception.
function leaseFloorSeconds(repo) {
  const lib = path.join(__dirname, 'residue-config.js');
  try {
    const result = spawnSync(process.execPath, [lib, '--field', 'lease_hours'], { encoding: 'utf8', timeout: 10000, env: { ...process.env, AUTOPILOT_CONFIG_FILE: process.env.AUTOPILOT_CONFIG_FILE || '' } });
    if (result.status !== 0) return null;
    const hours = Number((result.stdout || '').trim());
    if (!Number.isFinite(hours) || hours <= 0) return null;
    return Math.floor(hours * 3600);
  } catch { return null; }
}

// --- the closeout -------------------------------------------------------------------------

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i === -1 ? '' : (argv[i + 1] || '');
}

function readIntentRecords(repo, runId) {
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common.rc !== 0) return [];
  const dir = path.join(common.out, 'autopilot-worktree-creation');
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    let rec;
    try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { out.push({ file, broken: true }); continue; }
    if (rec && rec.run_id === runId) out.push({ file, rec });
  }
  return out;
}

function closeout(input) {
  const repo = path.resolve(input.repo || process.cwd());
  const runId = input.run || '';
  // The rail passes --owner-pid: the dispatch shell pid that `activate` recorded as the
  // registry owner. The registry release refuses (rc 22) a presented pid that differs from
  // the stored owner, so the release below must present THIS value, never process.pid (the
  // node closeout child is a different process). Absent => fall back to process.pid (the
  // pre-wiring shape: an owner-less record, or a caller that recorded this pid).
  const ownerPid = Number.isInteger(input.ownerPid) && input.ownerPid > 0 ? input.ownerPid : process.pid;
  const worktree = input.worktree ? path.resolve(input.worktree) : '';
  const outcome = input.outcome || 'interrupted';
  const exitCode = input.exitCode || '';
  const base = { schema: SCHEMA, run_id: runId, worktree: worktree || null, outcome, exit_code: exitCode || null };
  const id = resourceIdFor(runId);
  if (!id) {
    warn(`invalid run id; refusing: ${runId}`);
    return { ...base, ok: false, action: 'failed', why: 'invalid run id' };
  }
  const seam = registryCli(input.registryCli);
  if (!seam.ok) {
    // Missing CLI is the disabled case: fail-open, one stderr line, nothing done, rc unchanged.
    warn(seam.why);
    return { ...base, ok: false, action: 'skipped', why: seam.why };
  }
  const version = registryVersion(seam.cli);
  if (!version.ok) {
    warn(`registry version incompatible: ${version.why}`);
    return { ...base, ok: false, action: 'failed', why: version.why };
  }

  const intents = readIntentRecords(repo, id);
  const intent = intents.find((i) => i.rec) || intents[0] || null;
  const plannedPath = (intent && intent.rec && intent.rec.planned_path) || worktree;

  // Path sentinel: every mutation is bound to the rail's own worktree path.
  if (worktree && plannedPath && path.resolve(plannedPath) !== worktree) {
    warn(`path sentinel mismatch: record path ${plannedPath} != worktree ${worktree}; keeping resource`);
    return { ...base, ok: false, action: 'failed', why: 'path_sentinel_mismatch' };
  }

  const got = registryGet(seam.cli, id);
  if (!got.ok && !got.missing) {
    warn(`registry read failed for ${id}: ${got.why}; keeping resource`);
    return { ...base, ok: false, action: 'failed', why: `registry_read_failed: ${got.why}` };
  }
  if (got.missing) {
    // No registry record: nothing to close out. When an intent still exists, the create never
    // landed — record the trace so `recover` (or the reaper) can retry, and keep the intent.
    if (intent) {
      warn(`no registry record for ${id}; create_or_activate_failed trace kept in the intent`);
      return { ...base, ok: true, action: 'trace_only', why: 'no_registry_record', intent: intent.file };
    }
    return { ...base, ok: true, action: 'noop', why: 'no_registry_record' };
  }

  const rec = got.rec;
  const rev = Number(rec.revision);
  const gen = Number(rec.owner_generation);
  if (!Number.isFinite(rev) || !Number.isFinite(gen)) {
    warn(`registry record for ${id} has no numeric revision/owner_generation; keeping resource`);
    return { ...base, ok: false, action: 'failed', why: 'record_identity_unreadable' };
  }
  if (rec.path && worktree && path.resolve(rec.path) !== worktree) {
    warn(`path sentinel mismatch: registry path ${rec.path} != worktree ${worktree}; keeping resource`);
    return { ...base, ok: false, action: 'failed', why: 'path_sentinel_mismatch' };
  }
  if (rec.state === 'removed' || rec.state === 'released') {
    return { ...base, ok: true, action: 'noop', why: `state_${rec.state}` };
  }

  // 0) create/activate failure class (plan step 5): the record is stuck in `creating` — the add
  //    or the activate never completed. `fail` it with the trace reason; never pretend active,
  //    never fabricate a handoff. The intent stays for the retry (`recover`).
  if (rec.state === 'creating' || input.retainReason === 'create_or_activate_failed') {
    const err = input.createError || 'create_or_activate_failed';
    const f = runRegistry(seam.cli, [
      'fail', '--id', id, '--reason', 'create_or_activate_failed', '--error', err,
      '--expect-revision', String(rev),
    ]);
    if (f.rc !== 0) {
      warn(`fail refused for ${id} (rc=${f.rc}); intent kept for retry`);
      return { ...base, ok: false, action: 'failed', why: `fail_failed: rc=${f.rc}`, intent: intent ? intent.file : null };
    }
    return { ...base, ok: true, action: 'failed_recorded', why: 'create_or_activate_failed', intent: intent ? intent.file : null };
  }

  // 1) finish (CAS): the owner exit report. active only (creating was failed above); a replayed
  //    finish is the CLI's idempotent no-op (rc 0, record unchanged).
  const fin = runRegistry(seam.cli, [
    'finish', '--id', id, '--expect-revision', String(rev), '--expect-generation', String(gen),
    '--exit-code', String(exitCode || '0'), '--reason', `closeout:${outcome}`,
  ]);
  if (fin.rc !== 0) {
    warn(`finish refused for ${id} (rc=${fin.rc}): ${fin.stderr || fin.stdout}; keeping resource`);
    return { ...base, ok: false, action: 'failed', why: `finish_failed: rc=${fin.rc}` };
  }

  // 2) re-read: every later CAS uses the revision finish just wrote.
  const after = registryGet(seam.cli, id);
  if (!after.ok) {
    warn(`post-finish read failed for ${id}: ${after.why}; keeping resource`);
    return { ...base, ok: false, action: 'failed', why: 'post_finish_read_failed' };
  }
  const rev2 = Number(after.rec.revision);

  // 3) retain class: NEVER release. Deadline = later of (now + lease floor, existing lease).
  const keepReason = input.retainReason || '';
  const retainable = keepReason
    || ['dirty', 'secret_in_diff', 'scope_violation', 'question_suspected', 'boundary_rejected',
        'main_checkout_mutated', 'engine_unavailable', 'failure', 'failed', 'verify_failed',
        'verify_timeout', 'no_matching_test', 'verify_env_error', 'verify_inconclusive',
        'interrupted', 'detach_keep', 'reap_failed', 'kept_committed'].includes(outcome);
  if (retainable) {
    // Deadline = the LATER of (now + residue lease floor, explicit --lease-until, existing
    // retain_until). Comparisons stay in the fixed-width UTC format (plan: no mixed formats).
    const existing = ISO_RE.test(after.rec.retain_until || '') ? after.rec.retain_until : '';
    let until = existing;
    const floor = leaseFloorSeconds(repo);
    if (floor != null) {
      const floorIso = isoFromEpoch(Math.floor(Date.now() / 1000) + floor);
      if (floorIso && floorIso > until) until = floorIso;
    }
    if (input.leaseUntil && Number.isFinite(Number(input.leaseUntil))) {
      const explicit = isoFromEpoch(Number(input.leaseUntil));
      if (explicit && explicit > until) until = explicit;
    }
    if (!ISO_RE.test(until)) {
      // No computable deadline: protect --unknown and forbid automatic reclaim.
      const prot = runRegistry(seam.cli, ['protect', '--id', id, '--reason', keepReason || outcome, '--unknown', '--expect-revision', String(rev2)]);
      if (prot.rc !== 0) {
        warn(`protect refused for ${id} (rc=${prot.rc}); keeping resource active`);
        return { ...base, ok: false, action: 'failed', why: `protect_failed: rc=${prot.rc}` };
      }
      return { ...base, ok: true, action: 'protected', retain_reason: keepReason || outcome, release_ok: false };
    }
    const ret = runRegistry(seam.cli, ['retain', '--id', id, '--until', until, '--reason', keepReason || outcome, '--expect-revision', String(rev2)]);
    if (ret.rc !== 0) {
      warn(`retain refused for ${id} (rc=${ret.rc}); keeping resource active, release forbidden`);
      return { ...base, ok: false, action: 'failed', why: `retain_failed: rc=${ret.rc}` };
    }
    return { ...base, ok: true, action: 'retained', retain_reason: keepReason || outcome, retain_until: until, release_ok: false };
  }

  // 4) release class: only with PROVEN reclaimability — integration evidence + no live pid.
  const integSha = resolveIntegrationSha(repo, input.integrationRef || 'develop');
  const ancestor = headIsAncestor(repo, worktree, integSha);
  const pids = livePidsIn(worktree);
  if (!ancestor || pids === null || (pids && pids.length > 0)) {
    const why = !ancestor ? 'integration_unproven' : (pids === null ? 'liveness_unknown' : 'live_pid');
    const floor = leaseFloorSeconds(repo);
    let until = floor != null ? isoFromEpoch(Math.floor(Date.now() / 1000) + floor) : '';
    if (!ISO_RE.test(until)) {
      const prot = runRegistry(seam.cli, ['protect', '--id', id, '--reason', why, '--unknown', '--expect-revision', String(rev2)]);
      if (prot.rc !== 0) {
        warn(`protect refused for ${id} (rc=${prot.rc}); keeping resource`);
        return { ...base, ok: false, action: 'failed', why: `protect_failed: rc=${prot.rc}` };
      }
      return { ...base, ok: true, action: 'protected', retain_reason: why, release_ok: false };
    }
    const ret = runRegistry(seam.cli, ['retain', '--id', id, '--until', until, '--reason', why, '--expect-revision', String(rev2)]);
    if (ret.rc !== 0) {
      warn(`retain refused for ${id} (rc=${ret.rc}); keeping resource`);
      return { ...base, ok: false, action: 'failed', why: `retain_failed: rc=${ret.rc}` };
    }
    return { ...base, ok: true, action: 'retained', retain_reason: why, retain_until: until, release_ok: false };
  }

  const rel = runRegistry(seam.cli, [
    'release', '--id', id, '--owner-generation', String(gen), '--handoff', 'complete',
    '--expect-revision', String(rev2),
    ...(input.seat ? ['--seat', input.seat] : []),
    ...(input.session ? ['--session', input.session] : []),
    ...(Number.isInteger(ownerPid) && ownerPid > 0 ? ['--pid', String(ownerPid)] : []),
  ]);
  if (rel.rc !== 0) {
    // A release refusal (owner mismatch, CAS) is a failure to keep — never delete.
    warn(`release refused for ${id} (rc=${rel.rc}): ${rel.stderr || rel.stdout}; keeping resource`);
    return { ...base, ok: false, action: 'failed', why: `release_failed: rc=${rel.rc}` };
  }
  // Release is the ONLY handoff to H09 apply. This module never calls the finalizer.
  return { ...base, ok: true, action: 'released', release_ok: true, handoff: 'complete' };
}

// --- recover: the persistent-intent retry / CLI-recovery entry -------------------------------

function recover(input) {
  const repo = path.resolve(input.repo || process.cwd());
  const runId = input.run || '';
  const id = resourceIdFor(runId);
  if (!id) {
    warn(`invalid run id; refusing: ${runId || '(empty)'}`);
    return { schema: SCHEMA, ok: false, action: 'failed', why: 'invalid run id' };
  }
  const intents = readIntentRecords(repo, id);
  if (intents.length === 0) {
    return { schema: SCHEMA, ok: true, action: 'noop', why: 'no intent records for run' };
  }
  // recover-path-sentinel fix: readIntentRecords returns {file, rec} WRAPPERS —
  // planned_path lives on rec, not on the wrapper. The old `(intents.find(...) || {}).
  // planned_path` read the wrapper, so planned was ALWAYS empty and closeout ran with no
  // worktree: both path-sentinel comparisons inside closeout were skipped before fail.
  // Take rec.planned_path from the first intent that actually carries one and pass that
  // ABSOLUTE path as closeout's worktree, so a mismatch returns path_sentinel_mismatch
  // without mutating. An explicit --worktree still wins (the caller bound the path).
  const planned = (intents.find((i) => i.rec && typeof i.rec.planned_path === 'string' && i.rec.planned_path) || { rec: {} }).rec.planned_path || '';
  const worktree = input.worktree || planned;

  // Owner-alive guard (the recovery must never race a live owner): the registry record's pid is
  // the owner identity. Alive => refuse without --force; dead/unknown => proceed so the
  // create_or_activate_failed trace can be re-driven (fail) or the retain floor applied.
  const seam = registryCli(input.registryCli);
  if (seam.ok) {
    const got = registryGet(seam.cli, id);
    if (got.ok) {
      const owner = ownerLiveness(got.rec);
      if (owner.state === 'alive' && !input.force) {
        warn(`recorded owner pid ${owner.pid} is alive; recovery refused (pass --force only after verifying the owner)`);
        return { schema: SCHEMA, ok: false, action: 'failed', why: 'owner_alive', pid: owner.pid };
      }
    }
  }

  const result = closeout({
    repo,
    run: runId,
    worktree: input.worktree || planned,
    outcome: input.outcome || 'interrupted',
    retainReason: 'create_or_activate_failed',
    integrationRef: input.integrationRef || 'develop',
    registryCli: input.registryCli,
    seat: input.seat,
    session: input.session,
  });
  return { ...result, recovered: true };
}

// --- registry inventory: read-only listing for the operator / sweep -------------------------

function inventory(input) {
  const seam = registryCli(input.registryCli);
  if (!seam.ok) {
    warn(seam.why);
    return { schema: SCHEMA, ok: false, action: 'skipped', why: seam.why, resources: [] };
  }
  const list = runRegistry(seam.cli, ['list', '--json']);
  if (list.rc !== 0) {
    warn(`registry list failed (rc=${list.rc}): ${list.stderr || list.stdout}`);
    return { schema: SCHEMA, ok: false, action: 'failed', why: `list_failed: rc=${list.rc}`, resources: [] };
  }
  let rows;
  try { rows = JSON.parse(list.stdout); } catch { rows = null; }
  if (!Array.isArray(rows)) {
    warn('registry list --json output is not an array');
    return { schema: SCHEMA, ok: false, action: 'failed', why: 'list_not_an_array', resources: [] };
  }
  return {
    schema: SCHEMA,
    ok: true,
    action: 'listed',
    count: rows.length,
    resources: rows.map((r) => ({
      id: r.resource_id != null ? String(r.resource_id) : '',
      state: r.state != null ? String(r.state) : '',
      path: r.path != null ? String(r.path) : '',
      branch_ref: r.branch_ref != null ? String(r.branch_ref) : '',
      owner_generation: Number.isFinite(Number(r.owner_generation)) ? Number(r.owner_generation) : null,
      revision: Number.isFinite(Number(r.revision)) ? Number(r.revision) : null,
      retain_until: r.retain_until != null ? String(r.retain_until) : '',
      pid: Number.isFinite(Number(r.pid)) ? Number(r.pid) : null,
    })),
  };
}

function main(argv) {
  const cmd = argv[2];
  const ownerPidRaw = arg(argv, '--owner-pid');
  const ownerPid = ownerPidRaw !== '' && Number.isInteger(Number(ownerPidRaw)) ? Number(ownerPidRaw) : null;
  const input = {
    repo: arg(argv, '--repo'),
    run: arg(argv, '--run'),
    worktree: arg(argv, '--worktree'),
    branch: arg(argv, '--branch'),
    outcome: arg(argv, '--outcome'),
    exitCode: arg(argv, '--exit-code'),
    retainReason: arg(argv, '--retain-reason'),
    leaseUntil: arg(argv, '--lease-until'),
    integrationRef: arg(argv, '--integration-ref'),
    registryCli: arg(argv, '--registry-cli'),
    seat: arg(argv, '--seat'),
    session: arg(argv, '--session'),
    createError: arg(argv, '--create-error'),
    ownerPid,
    force: argv.includes('--force'),
  };
  if (cmd === 'closeout') {
    process.stdout.write(`${JSON.stringify(closeout(input))}\n`);
    return 0;
  }
  if (cmd === 'recover') {
    process.stdout.write(`${JSON.stringify(recover(input))}\n`);
    return 0;
  }
  if (cmd === 'inventory') {
    process.stdout.write(`${JSON.stringify(inventory(input))}\n`);
    return 0;
  }
  process.stderr.write('usage: wt-registry-closeout.js closeout|recover|inventory --repo <dir> --run <run-id> [...]\n');
  return 2;
}

if (require.main === module) {
  process.exit(main(process.argv));
}

module.exports = { closeout, recover, inventory, nowIso, isoFromEpoch, livePidsIn, headIsAncestor, ownerLiveness };