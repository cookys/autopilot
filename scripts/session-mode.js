#!/usr/bin/env node
/**
 * session-mode.js — orchestrator-mode marker CLI (A1/A2 support, v2.32.27).
 *
 * Written by depth-0 at /l3 /l4 /l5 /l6 entry; read by the orchestrator-edit-gate
 * and context-budget hooks. One marker file per session id. The marker is the per-session RECORD
 * (mods P1W MARKER, plan R5.6): `level: null` is a PLAIN session (no orchestrator mode) — written by the
 * SessionStart ensure in hooks/runs-watch-autostart.js for opted-in repos and by `set` without --level.
 * Every mode reader treats level:null exactly like an absent marker (readMarker() returns null for it);
 * the fields meant to be read from a plain record are project_key, root_run_id, size, stage, started_at.
 * level ∈ {l3,l4,l5,l6} is unchanged; any other non-null level is still an invalid marker:
 *   ${AUTOPILOT_SESSION_MODE_DIR:-~/.autopilot/session-mode}/<session-id>.json
 *   { session_id, level, repo_root, started_at, expires_at, entry_level?, fallback_reason?,
 *     mission_routing?, repo_identity?, project_key?, root_run_id?, campaign_roots?, size?, urgent?, bug?, base_ref?, stage?, ... }
 *   (level is null for a plain session. A plain session is ONE JOB like any other (mods P1W PLAINROOT, plan R5.7):
 *   `set` and the SessionStart ensure assign root_run_id with the same rule as `set --level` — explicit --root-run-id
 *   > AUTOPILOT_ROOT_RUN_ID > a minted `job-<ts>-<rand>` (resolveJobRoot, the only minting site). The ensure never
 *   overwrites, so compact/resume keep the root; an EXPIRED marker is replaced by a new marker with a NEW root.
 *   repo_identity/project_key/root_run_id are additive, null when underivable; `set` also writes
 *   ~/.autopilot/live-pointer.json — src/status/live-pointer.js)
 *   size/urgent/bug/base_ref (stage-graph P2a, plan §2.9): `set --size XS|S|M|L|XL [--urgent] [--bug] [--base-ref <sha>]`
 *   without --level creates a plain marker or merges into the live one (level preserved), under the marker lock;
 *   --size only moves up; base_ref defaults to `git merge-base HEAD develop|main|master` (null + stderr note when
 *   underivable). stage/stage_set_at/unit/review_families/high_risk are written by scripts/stage-advance.js.
 *   fleet_task_id (D8a): `set --fleet-task <id>` stores it on the same lock + atomic rename, alone or with --size /
 *   --new-task. The id is non-empty, has no whitespace, and is at most 64 characters (exit 2, marker untouched,
 *   otherwise). A later merge `set` without the flag keeps it; a different id replaces it. `status` JSON includes it.
 *   coarse_stage is written only by `stage-advance.js --coarse` and is cleared by --new-task with the other position
 *   fields. A bare plain `set` or `set --level` rebuilds the marker (same as size): the id is kept only when passed.
 *   `set --new-task [--size ...] [--urgent] [--bug] [--base-ref <sha>] [--fleet-task <id>] [--level <the live level>]` starts a SECOND task
 *   in the same live session: it clears stage, stage_set_at, unit, review_families, high_risk, coarse_stage and the task-scoped
 *   size/urgent/bug/base_ref (re-sent or re-derived, so a new task never inherits the previous task's flags or diff
 *   base), keeps level, entry_level, fallback_reason, mission_*, root_run_id, repo_root, started_at, expires_at,
 *   campaign_roots, fleet_task_id (unless --fleet-task replaces it) and every other session-scoped field, and records task_seq (1 for a session's first task, +1 per
 *   --new-task) and task_started_at. Size may go down (the upward-only rule is per task). Choice: allowed from ANY
 *   stage; when the previous task is not at `finish` a one-line stderr warning says so (a refusal would strand a
 *   session whose task was abandoned or finished off-graph; the warning keeps the abandonment visible). --level, when
 *   given, must equal the live marker's level (exit 2 otherwise; it never re-admits Mission routing). With no live
 *   marker it creates a plain one (task_seq 1). Without --new-task `set` is unchanged (size only moves up, stage kept).
 *   campaign_roots (mods P1W SCOPE, `bind-campaign-root`): the Mission roots of the campaigns this /l5-/l6 session
 *   launched (<= 8, newest last). The engine's sealed Mission root can never equal the marker's job root (the marker is
 *   set before prepare/grant mint the mission), so this is the only link from a session to the campaign it runs; the
 *   watcher and the band read the union {root_run_id} + campaign_roots.
 *   The marker carries no phase fields (removed in stage-graph P2b, plan §0.7) and the old phase flag is a usage error;
 *   the work position is `stage`/`stage_set_at`/`unit`, written by scripts/stage-advance.js.
 *
 * Design notes (see project/plans/_archive/2026/07/2026-07-14-context-budget-orchestrator-gate.md):
 * - Host-stable path (~/.autopilot, NOT $TMPDIR) — docker-exec contexts see the
 *   same marker (Gemini panel finding).
 * - set OVERWRITES: /l3 re-entry after an /l5 run in the same session records
 *   level:l3, so the gate goes no-op instead of denying inline edits (MiniMax
 *   stale-marker-vs-mode-change finding).
 * - TTL (default 24h): expired ⇒ status active:false — fail-open, a crashed
 *   session can never block a later one.
 * - Atomic write via tmp+rename; corrupt marker reads as active:false.
 * - A marker write also sweeps its own directory best-effort: markers whose expires_at is
 *   MORE than 24h in the past (or, missing/unparsable expires_at, mtime older than 7 days)
 *   are removed — at most 500 per write, .json only, never the marker being written. The
 *   live mod re-stat'ed every marker listed in an envelope on every poll, so the dead ones
 *   had to stop accumulating. Every removal (write-time, `sweep`, reader-side) goes through
 *   the locked re-verification unlinkIfStillExpired. Lifecycle (plan §5.A): SessionEnd's
 *   hooks/session-mode-end.js calls endSession() — plain markers are deleted, unexpired
 *   l3–l6 without campaigns are clamped to now + 20 min (RESUME_GRACE_MS; the first prompt
 *   after a /clear re-arms the full TTL via hooks/session-mode-refresh.js), unexpired l5/l6
 *   with campaign_roots are kept, expired ones are deleted before any retention check;
 *   `sweep [--max N] [--grace-ms M]` is the bounded CLI cleanup (readers pass grace-ms 0).
 *
 * Usage:
 *   node scripts/session-mode.js set --level l3|l4|l5|l6 [--entry-level l3|l4|l5|l6]
 *     [--fallback none|solo|precondition_failed] [--repo-root <dir>] [--ttl-hours N]
 *   node scripts/session-mode.js set [--level none] [--repo-root <dir>] [--ttl-hours N] [--root-run-id <id>] [--fleet-task <id>]
 *     (no --level, or --level none: write a PLAIN-session marker, level null, replacing this session's plain or
 *     expired marker — exit 2 when an unexpired l3-l6 marker exists (use `clear`); no Mission routing, no entry_level. `status` prints it as level "none" with active:false.)
 *   node scripts/session-mode.js bind-campaign-root --root <id> (--repo-identity <git-common-dir:...> | --repo-root <dir>)
 *     (record <id> in THIS session's own marker `campaign_roots`: locked, atomic, idempotent, newest last, <= 8. Refuses
 *     (exit 3, one stderr line, marker untouched) unless the marker exists, is unexpired, is level l5/l6 and its repo
 *     identity equals the given one; exit 2 for a usage error or an unsafe id. Never creates or scans other markers.)
 *   node scripts/session-mode.js clear [--task-status-receipt <file> --root-run-id <id>]
 *   node scripts/session-mode.js retire --session <id> --integration-receipt <file>
 *     [--integration-ref <ref>] [--lineage <adoption-key>] [--repo-root <dir>]
 *   node scripts/session-mode.js status
 *   node scripts/session-mode.js sweep [--max N] [--grace-ms M]
 *     (bounded cleanup of the marker dir: prints {removed, remaining}; --max 0 = no cap;
 *      --grace-ms 0 = past-expiry is dead now, reader-side)
 *
 * retire (v2.36.48): retire ANOTHER session's managed marker for this repo once its
 * deliverable is integrated. The marker-to-campaign bridge in dispatch-hetero.sh checks
 * only the CALLER'S OWN marker (session_id == CLAUDE_CODE_SESSION_ID; with that variable
 * unset it still scans every marker in the directory) and refuses a live one whose graph
 * digest differs from the sealed campaign's. A finished deliverable's marker used to have
 * no exit short of its 24h TTL (or hand deletion, which is gate-input deletion); since
 * BL-0009 another session's leftover no longer fences this one, but `retire` remains the
 * evidence-backed way to remove a marker. `retire` re-derives completion instead of trusting a claim
 * (ADR-0001): the marker's graph digest names a Mission lineage in the repo's
 * registry; that lineage holds a claim for `unit_id`; the receipt from
 * `scripts/record-integration.js` names that claim's branch as source_ref; and git
 * proves source_sha ⊂ accepted_sha ⊂ --integration-ref (default develop). Only then
 * is the marker unlinked. A marker records only its graph digest, so when a re-adopted
 * plan left two lineages on one digest the verb fails closed until --lineage names the
 * integrated one (reviewer MUST-FIX, 2026-09-15).
 * Exit: 0 ok / 2 usage-or-invalid-args.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { canonicalDigest } = require('../src/engine/campaign-verification');
const { admitMissionRouting } = require('./mission-routing-admission');
const { scopeFromCwd } = require('../src/status/project-key');
const { writeLivePointer } = require('../src/status/live-pointer');
const { withWriteLock } = require('./lib/jsonl-store');
const workOrderPlan = require('./lib/work-order-plan');
const fleetTask = require('./lib/fleet-task');
const classEscalation = require('./lib/class-escalation');

const LEVELS = new Set(['l3', 'l4', 'l5', 'l6']);
const DEFAULT_TTL_HOURS = 24;
const PHASE_LOCK_TIMEOUT_MS = 8000;
const CAMPAIGN_ROOTS_MAX = 8;
const CAMPAIGN_ROOT_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const DEV_FLOW_ADMISSION_REJECTION_CODE = 'DEV_FLOW_ADMISSION_REQUIRED_OR_STALE';
const ROUTING_KEYS = Object.freeze([
  'status',
  'admitted',
  'would_block',
  'prior_marker_status',
  'admission',
]);
const ADMISSION_KEYS = Object.freeze([
  'schema_version',
  'artifact_type',
  'authority_status',
  'repo_identity',
  'mission_policy_digest',
  'mission_graph_digest',
  'sources_digest',
  'deliverable_count',
  'source_authoring_unit_count',
  'critical_path',
  'batch_count',
  'reservation_totals',
  'admission_digest',
]);
const RESERVATION_KEYS = Object.freeze([
  'campaigns',
  'wall_seconds',
  'tool_calls',
  'engine_attempts',
  'external_wait_seconds',
  'canonical_changed_files',
  'output_bytes',
]);
const MISSION_NOOP_KEYS = Object.freeze([
  'schema_version',
  'artifact_type',
  'admission_digest',
  'noop_adoptions',
  'noop_short_circuit',
  'dispatcher_called',
  'mutation_attempts',
  'gate_attempts',
  'resources_created',
  'digest',
]);
const NOOP_ADOPTION_KEYS = Object.freeze([
  'graph_node_id',
  'dispatcher_called',
  'mutation_attempts',
  'gate_attempts',
  'resources_created',
  'noop_receipt_digest',
  'noop_receipt',
  'source_work_order_id',
  'source_work_order_digest',
]);

// BL-0017 (a): the same one-line hint is in dispatch-author.sh, dispatch-hetero.sh and
// hooks/dispatch-model-guard.js (hooks/tests/blocked-dispatch-guidance.test.sh pins all four equal).
const MASK_LINE = 'To run a non-strict dispatch in this session, prefix that one command with: AUTOPILOT_SESSION_MODE_DIR=$(mktemp -d)';

function markerDir() {
  return process.env.AUTOPILOT_SESSION_MODE_DIR
    || path.join(os.homedir(), '.autopilot', 'session-mode');
}

function normalizeSessionId(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

// The portable explicit binding remains first for managed/controller callers.
// A host may provide CODEX_THREAD_ID, but the Codex lifecycle shell bridge is
// not assumed or claimed; cwd remains the final fallback for an unbound caller.
function getSessionId() {
  const raw = process.env.AUTOPILOT_SESSION_ID
    || process.env.CLAUDE_CODE_SESSION_ID
    || process.env.CLAUDE_SESSION_ID
    || process.env.CODEX_THREAD_ID
    || process.cwd();
  return normalizeSessionId(raw);
}

function markerPath() {
  return path.join(markerDir(), `${getSessionId()}.json`);
}

// plan dispatch-tree step 3b (D7, section 6): ONE resolver for every marker WRITER. Let P =
// AUTOPILOT_PARENT_SESSION_ID (the id a rail exports to its child runner = the rail's own write target).
//   rule 1  P unset: payload, explicit, then today's getSessionId() chain (env AUTOPILOT_SESSION_ID,
//           CLAUDE_CODE_SESSION_ID, CLAUDE_SESSION_ID, CODEX_THREAD_ID, cwd). Unchanged.
//   rule 2  P set: payload and explicit (each unless equal to P), then CLAUDE_CODE_SESSION_ID only when it
//           differs from P (Claude replaces it in its children). Every other env source and cwd is refused: a
//           process with P set cannot tell its own value from an inherited one.
// -> { id, source } with source in payload | explicit | env:<NAME> | cwd; or { id: null, source, refused: true,
// reason } where `source` names what rule 1 would have written under. Inherited ids are read-only (rule 4).
const ENV_ID_CHAIN = ['AUTOPILOT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID'];
function resolveMarkerWriteTarget({ payloadId, explicitId, env = process.env } = {}) {
  const hasValue = (v) => typeof v === 'string' && v !== '' && normalizeSessionId(v) !== '';
  const parentRaw = typeof env.AUTOPILOT_PARENT_SESSION_ID === 'string' ? env.AUTOPILOT_PARENT_SESSION_ID.trim() : '';
  const parent = parentRaw ? normalizeSessionId(parentRaw) : '';
  const named = [['payload', payloadId], ['explicit', explicitId]];
  if (!parent) {
    for (const [source, v] of named) if (hasValue(v)) return { id: normalizeSessionId(v), source };
    for (const name of ENV_ID_CHAIN) if (env[name]) return { id: normalizeSessionId(env[name]), source: `env:${name}` };
    return { id: normalizeSessionId(process.cwd()), source: 'cwd' };
  }
  for (const [source, v] of named) {
    if (!hasValue(v)) continue;
    if (normalizeSessionId(v) === parent) {
      return { id: null, source, refused: true, reason: `the ${source} session id is the parent session ${parent}; a child never writes the parent's marker` };
    }
    return { id: normalizeSessionId(v), source };
  }
  const cc = env.CLAUDE_CODE_SESSION_ID;
  if (hasValue(cc) && normalizeSessionId(cc) !== parent) return { id: normalizeSessionId(cc), source: 'env:CLAUDE_CODE_SESSION_ID' };
  const first = ENV_ID_CHAIN.find((name) => env[name]);
  const source = first ? `env:${first}` : 'cwd';
  return {
    id: null,
    source,
    refused: true,
    reason: `AUTOPILOT_PARENT_SESSION_ID is set (${parent}) and the only id available is inherited (${source}); an inherited id is read-only`,
  };
}

// The target a writer commits to. A refusal is one stderr line (the caller prints it) and exit 3; nothing is
// touched before this returns. With P unset the id equals getSessionId() (plus an explicit id, none by default).
function writeTarget(opts = {}) {
  const t = resolveMarkerWriteTarget(opts);
  if (t.refused) return t;
  return { ...t, file: path.join(markerDir(), `${t.id}.json`) };
}

function refusalLine(cmd, t) {
  return `session-mode: ${cmd}: marker write refused (source ${t.source}): ${t.reason}; no file touched\n`;
}

// The ORCHESTRATOR marker: null for absent, expired, corrupt, and for a plain-session record (level null).
// Every mode gate reads this one, so "plain session" == "no marker" for them by construction.
function readMarker() {
  const m = readSessionRecord();
  return m && m.level !== null ? m : null;
}

// The per-session record: an orchestrator marker (l3-l6) OR a plain-session marker (level null), unexpired.
// For callers that read the record's own fields (root_run_id, project_key, size, stage) rather than the mode.
// No argument: the env-keyed session (getSessionId). A hook, which gets the session id in its payload, passes it.
function readSessionRecord(sessionId) {
  try {
    const file = sessionId === undefined ? markerPath() : path.join(markerDir(), `${normalizeSessionId(sessionId)}.json`);
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!m || typeof m !== 'object') return null;
    if (m.level !== null && !LEVELS.has(m.level)) return null;
    if (!m.expires_at || Date.parse(m.expires_at) <= Date.now()) return null; // expired ⇒ fail-open
    return m;
  } catch {
    return null; // absent or corrupt ⇒ fail-open
  }
}

// ONE answer to "which root does this session own, and is the session still alive". Every reader that wants a root
// (open-decision, ask-decision, the turn scope, the workflow snapshot, the decision ledger stamp) calls this instead of
// testing expires_at itself, so they cannot disagree. Gates keep readSessionRecord: for them an expired marker means fail-open.
// Alive = marker unexpired, OR (marker expired but the session's turn file <live>/turn/<sid>.json is still there and its last
// activity (`since`, written on UserPromptSubmit and Stop) is within one marker TTL). The turn file is removed on SessionEnd, so
// a session that really ended stays expired; a session that outlived the 24 h marker keeps its root while it keeps working.
// Never "expired counts as valid": no turn file or a stale one => the root is dropped. Returns
// { root, session, found, expired, live_via: 'marker'|'turn'|null }; never throws.
function readSessionRoot(sessionId, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const session = normalizeSessionId(sessionId === undefined ? getSessionId() : sessionId);
  const out = { root: null, session, found: false, expired: null, live_via: null };
  let m;
  try {
    const dir = opts.markerDir || markerDir();
    m = JSON.parse(fs.readFileSync(path.join(dir, `${session}.json`), 'utf8'));
  } catch { return out; }
  if (!m || typeof m !== 'object') return out;
  if (m.level != null && !LEVELS.has(m.level)) return out; // a marker with no level is a plain session (legal); only an unknown level is refused
  out.found = true;
  const expires = Date.parse(m.expires_at);
  out.expired = !(expires > now);
  if (!out.expired) out.live_via = 'marker';
  else if (opts.alive === true) out.live_via = 'caller'; // the caller is itself proof of life (a prompt is arriving now)
  else {
    try {
      const base = opts.liveBase || require('./lib/live-state-dir.js').resolveLiveDir({ warn: () => {} }).base;
      const t = JSON.parse(fs.readFileSync(path.join(base, 'turn', `${session}.json`), 'utf8'));
      const since = t && t.schema === 'autopilot.session-turn/1' ? Date.parse(t.since) : NaN;
      if (since > now - DEFAULT_TTL_HOURS * 3600 * 1000) out.live_via = 'turn';
    } catch { /* no live signal: stays expired */ }
  }
  if (out.live_via && typeof m.root_run_id === 'string' && m.root_run_id) out.root = m.root_run_id;
  out.marker = m;
  return out;
}

// Autonomous = an unexpired marker whose level is exactly l3-l6 (a plain marker, level null, is not). One definition for
// open-decision.js and hooks/owner-question-guard.js. No argument: the env-keyed session. Never throws.
function isAutonomousSession(sessionId) {
  try {
    const m = readSessionRecord(sessionId);
    return Boolean(m && typeof m.level === 'string' && LEVELS.has(m.level));
  } catch { return false; }
}

function exactKeys(value, expected) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');
}

function verifyMissionRoutingProjection(marker, expected) {
  const reject = (reason) => ({ valid: false, reason });
  if (!exactKeys(expected, [
    'repo_identity',
    'mission_policy_digest',
    'mission_graph_digest',
  ])) {
    return reject('expected Mission projection identity is invalid');
  }
  const routing = marker && marker.mission_routing;
  if (!exactKeys(routing, ROUTING_KEYS)) return reject('marker Mission routing shape is invalid');
  if (routing.status !== 'READY' || routing.admitted !== true || routing.would_block !== false) {
    return reject('marker Mission routing is not an enforced READY admission');
  }
  const admission = routing.admission;
  if (!exactKeys(admission, ADMISSION_KEYS)) return reject('marker Mission admission shape is invalid');
  if (!exactKeys(admission.reservation_totals, RESERVATION_KEYS)) {
    return reject('marker Mission reservation shape is invalid');
  }
  const { admission_digest: admissionDigest, ...body } = admission;
  if (!/^[a-f0-9]{64}$/u.test(admissionDigest || '')
      || canonicalDigest(body) !== admissionDigest) {
    return reject('marker Mission admission digest is invalid');
  }
  if (admission.schema_version !== 1
      || admission.artifact_type !== 'mission_routing_admission'
      || admission.authority_status !== 'enforce') {
    return reject('marker Mission admission authority is invalid');
  }
  for (const field of [
    'repo_identity',
    'mission_policy_digest',
    'mission_graph_digest',
  ]) {
    if (admission[field] !== expected[field]) {
      return reject(`marker Mission ${field} does not match campaign projection`);
    }
  }
  let missionNoop = null;
  if (Object.prototype.hasOwnProperty.call(marker, 'mission_noop')) {
    missionNoop = marker.mission_noop;
    if (!exactKeys(missionNoop, MISSION_NOOP_KEYS)) {
      return reject('marker Mission no-op shape is invalid');
    }
    const { digest, ...noopBody } = missionNoop;
    const allDeliverablesNoop = Array.isArray(missionNoop.noop_adoptions)
      && missionNoop.noop_adoptions.length > 0
      && missionNoop.noop_adoptions.length === admission.deliverable_count;
    if (!/^[a-f0-9]{64}$/u.test(digest || '')
        || canonicalDigest(noopBody) !== digest
        || missionNoop.schema_version !== 1
        || missionNoop.artifact_type !== 'mission_noop_adoption_set'
        || missionNoop.admission_digest !== admissionDigest
        || !Array.isArray(missionNoop.noop_adoptions)
        || missionNoop.noop_adoptions.some((item) => (
          !exactKeys(item, NOOP_ADOPTION_KEYS)
          || typeof item.graph_node_id !== 'string'
          || item.dispatcher_called !== false
          || item.mutation_attempts !== 0
          || item.gate_attempts !== 0
          || item.resources_created !== 0
          || !/^[a-f0-9]{64}$/u.test(item.noop_receipt_digest || '')
          || !item.noop_receipt
          || typeof item.noop_receipt !== 'object'
          || Array.isArray(item.noop_receipt)
          || item.noop_receipt.artifact_type !== 'noop_receipt'
          || item.noop_receipt.digest !== item.noop_receipt_digest
          || canonicalDigest(Object.fromEntries(
            Object.entries(item.noop_receipt).filter(([key]) => key !== 'digest'),
          )) !== item.noop_receipt_digest
          || typeof item.source_work_order_id !== 'string'
          || item.source_work_order_id.length === 0
          || !/^[a-f0-9]{64}$/u.test(item.source_work_order_digest || '')
        ))
        || missionNoop.noop_short_circuit
          !== (missionNoop.noop_adoptions.length > 0)
        || (allDeliverablesNoop
          ? (missionNoop.dispatcher_called !== false
            || missionNoop.mutation_attempts !== 0
            || missionNoop.gate_attempts !== 0
            || missionNoop.resources_created !== 0)
          : (missionNoop.dispatcher_called !== null
            || missionNoop.mutation_attempts !== null
            || missionNoop.gate_attempts !== null
            || missionNoop.resources_created !== null))) {
      return reject('marker Mission no-op digest/bindings are invalid');
    }
  }
  return {
    valid: true,
    admission_digest: admissionDigest,
    mission_noop: missionNoop,
  };
}

function devFlowAdmissionRejection(reason) {
  return {
    status: 'blocked',
    phase: 'dev_flow_admission',
    rejection_code: DEV_FLOW_ADMISSION_REJECTION_CODE,
    reason,
    dispatcher_called: false,
    model_calls: 0,
    mutation_attempts: 0,
    resources_created: 0,
  };
}

function readCampaignAuthority(campaignContract, repoRoot) {
  let contract = campaignContract;
  if (typeof campaignContract === 'string') {
    const absolute = path.isAbsolute(campaignContract)
      ? campaignContract : path.resolve(repoRoot, campaignContract);
    try {
      contract = JSON.parse(fs.readFileSync(absolute, 'utf8'));
    } catch (error) {
      return { error: `sealed campaign is unreadable: ${error.message}` };
    }
  }
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    return { error: 'sealed campaign is malformed' };
  }
  const runtime = contract.mission_runtime || contract.campaign_projection;
  const repoIdentity = contract.repo_identity
    || (contract.campaign_projection && contract.campaign_projection.repo_identity);
  if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)
      || typeof repoIdentity !== 'string'
      || !SHA256.test(runtime.mission_policy_digest || '')
      || !SHA256.test(runtime.mission_graph_digest || '')) {
    return { error: 'sealed campaign Mission projection is malformed' };
  }
  return {
    repo_identity: repoIdentity,
    mission_policy_digest: runtime.mission_policy_digest,
    mission_graph_digest: runtime.mission_graph_digest,
  };
}

// The sealed Mission root of a campaign contract (path or object), or null when it carries none / an unsafe one.
// Kept apart from readCampaignAuthority on purpose: verifyMissionRoutingProjection demands that object's EXACT key set.
function campaignRootRunId(campaignContract, repoRoot) {
  let contract = campaignContract;
  if (typeof campaignContract === 'string') {
    try {
      contract = JSON.parse(fs.readFileSync(path.resolve(repoRoot || process.cwd(), campaignContract), 'utf8'));
    } catch { return null; }
  }
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return null;
  const runtime = contract.mission_runtime || contract.campaign_projection;
  const root = runtime && typeof runtime === 'object' ? runtime.root_run_id : null;
  return isSafeCampaignRoot(root) ? root : null;
}

// Where managed admission applies at all.
//
// Admission binds a sealed session marker to the campaign's Mission projection,
// so it can only judge a campaign that carries one. dispatch-hetero.sh already
// draws that line: it runs admission only once a strict projection is bound and
// routes everything else to the session-mode gate. Callers that ran admission
// on every managed campaign rejected bounded non-Mission ones at the door
// permanently, because the closed contract schema gives them nowhere to put a
// projection -- a deny that no fixture and no caller could ever satisfy.
//
// A contract this cannot read is left to campaign intake rather than answered
// here. That is not a bypass: intake validates the contract before any
// dispatch, so an unreadable one reaches no effect either way, and it names the
// problem in the campaign's own vocabulary instead of reporting a stale session
// marker for a campaign nobody can even parse.
function campaignCarriesMissionProjection(campaignContract, repoRoot) {
  if (campaignContract === null || campaignContract === undefined || campaignContract === '') {
    return false;
  }
  let contract = campaignContract;
  if (typeof campaignContract === 'string') {
    const absolute = path.isAbsolute(campaignContract)
      ? campaignContract : path.resolve(repoRoot || process.cwd(), campaignContract);
    try {
      contract = JSON.parse(fs.readFileSync(absolute, 'utf8'));
    } catch (_error) {
      return false;
    }
  }
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return false;
  return Boolean(contract.mission_runtime || contract.campaign_projection);
}

function validateManagedDevFlowAdmission({
  repoRoot,
  effectiveLevel,
  campaignContract,
  markerFile,
  now = Date.now(),
} = {}) {
  const reject = (reason) => ({ valid: false, reason });
  // BL-0175: the marker this session reads is the one its writers write -- ONE resolver (3b), not getSessionId().
  // Below a rail (AUTOPILOT_PARENT_SESSION_ID set) an inherited id must not select the marker to judge.
  const target = resolveMarkerWriteTarget();
  if (target.refused) return reject(`session marker session unresolved: ${target.reason}`);
  if (!markerFile) markerFile = path.join(markerDir(), `${target.id}.json`);
  let stat;
  try {
    stat = fs.lstatSync(markerFile);
  } catch (error) {
    return reject(error.code === 'ENOENT'
      ? 'session marker absent'
      : `session marker malformed: ${error.message}`);
  }
  if (!stat.isFile()) return reject('session marker malformed: marker is not a regular file');
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  } catch (error) {
    return reject(`session marker malformed: ${error.message}`);
  }
  if (marker && typeof marker === 'object' && !Array.isArray(marker) && marker.level === null) {
    return reject('session marker absent'); // a plain-session record is not an orchestrator marker
  }
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)
      || !LEVELS.has(marker.level)
      || typeof marker.session_id !== 'string'
      || !marker.session_id
      || normalizeSessionId(marker.session_id) !== marker.session_id
      || typeof marker.repo_root !== 'string' || !path.isAbsolute(marker.repo_root)) {
    return reject('session marker malformed: identity fields are invalid');
  }
  if (marker.session_id !== target.id) {
    return reject('session marker session mismatch');
  }
  const startedAt = Date.parse(marker.started_at);
  const expiresAt = Date.parse(marker.expires_at);
  if (!Number.isFinite(startedAt) || !Number.isFinite(expiresAt) || startedAt > now) {
    return reject('session marker malformed: timestamps are invalid');
  }
  if (expiresAt <= now) return reject('session marker expired');
  if (!LEVELS.has(effectiveLevel) || marker.level !== effectiveLevel) {
    return reject(`session marker level mismatch: marker=${marker.level} effective=${effectiveLevel || 'absent'}`);
  }
  const currentRepoIdentity = markerRepoIdentity(path.resolve(repoRoot || process.cwd()));
  const markerIdentity = markerRepoIdentity(marker.repo_root);
  if (!currentRepoIdentity || !markerIdentity || markerIdentity !== currentRepoIdentity) {
    return reject('session marker repository mismatch');
  }
  const campaign = readCampaignAuthority(campaignContract, path.resolve(repoRoot || process.cwd()));
  if (campaign.error) {
    return reject(`session marker Mission projection mismatch: ${campaign.error}`);
  }
  if (campaign.repo_identity !== currentRepoIdentity) {
    return reject('session marker repository mismatch: sealed campaign identity differs');
  }
  const projection = verifyMissionRoutingProjection(marker, campaign);
  if (!projection.valid) {
    return reject(`session marker Mission projection mismatch: ${projection.reason}`);
  }
  const sourcesDigest = marker.mission_routing.admission.sources_digest;
  if (!SHA256.test(sourcesDigest || '')) {
    return reject('session marker Mission projection mismatch: sources_digest is invalid');
  }
  return {
    valid: true,
    marker_level: marker.level,
    repo_identity: currentRepoIdentity,
    mission_policy_digest: campaign.mission_policy_digest,
    mission_graph_digest: campaign.mission_graph_digest,
    sources_digest: sourcesDigest,
    admission_digest: projection.admission_digest,
  };
}

function gitToplevel() {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return process.cwd();
  }
}

// Valueless flags (stage-graph P2a): `--urgent` / `--bug` take no value, so they must not swallow the next token.
const BOOLEAN_FLAGS = new Set(['--urgent', '--bug', '--new-task', '--refresh']);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (BOOLEAN_FLAGS.has(argv[i])) args[argv[i].slice(2)] = true;
    else if (argv[i].startsWith('--')) { args[argv[i].slice(2)] = argv[i + 1]; i++; }
    else args._.push(argv[i]);
  }
  return args;
}

// Start the project watcher (mods plan P1a "誰起 watcher"). Fail-open: every outcome is at most one
// stderr line; the marker is already written and `set`'s exit code never depends on this.
// AUTOPILOT_RUNS_WATCH_AUTOSTART=0|false|off|no disables it, and so does leaving it unset under `node --test` (src/status/autostart-gate.js;
// hooks/tests/lib.sh exports 0 for every shell suite).
// stderr, not stdout: stdout is the marker JSON that callers parse.
function startProjectWatcher(marker, repoRoot) {
  if (!marker.project_key || require('../src/status/autostart-gate').autostartDisabled(process.env)) return;
  try {
    const { startWatcherDetached } = require('../src/status/runs-watch'); // affected-suites: lazy (gate above is closed under test)
    const r = startWatcherDetached({ key: marker.project_key, cwd: repoRoot, env: process.env, render: true });
    if (r.status === 'busy') {
      process.stderr.write(`session-mode: watcher already running for project ${marker.project_key} (pid ${r.holder === null || r.holder === undefined ? 'unknown' : r.holder}); not starting another\n`);
    } else if (r.status === 'flock_unavailable') {
      process.stderr.write('session-mode: watcher not started: flock(1) (util-linux) is not available on PATH\n');
    } else if (r.status === 'isolated') {
      process.stderr.write(`session-mode: watcher not started: isolated environment on a shared live dir (${r.message})\n`);
    } else if (r.status === 'live_dir_unusable') {
      process.stderr.write(`session-mode: watcher not started: live directory unusable: ${r.message}\n`);
    } else if (r.status === 'error') {
      process.stderr.write(`session-mode: watcher not started: ${r.message}\n`);
    }
  } catch (error) {
    process.stderr.write(`session-mode: watcher not started: ${error.message}\n`);
  }
}

// True only when the environment names a session. getSessionId() falls back to the cwd for an unbound caller, which
// is fine for reading but must never decide that a marker belongs to this process when something WRITES to it.
function hasExplicitSessionId(env = process.env) {
  return Boolean(env.AUTOPILOT_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || env.CODEX_THREAD_ID);
}

function isSafeCampaignRoot(root) {
  return typeof root === 'string' && CAMPAIGN_ROOT_ID.test(root) && root !== '.' && root !== '..';
}

// Record a campaign's Mission root in the calling session's OWN marker (mods P1W SCOPE). Everything is judged under
// the marker lock on a fresh read, so a concurrent writer cannot make a refused bind land. -> { ok, ... } | { ok:false, code, reason }.
function bindCampaignRoot({ root, repoIdentity, now = Date.now() } = {}) {
  const refuse = (code, reason) => ({ ok: false, code, reason });
  if (!isSafeCampaignRoot(root)) return refuse(2, 'invalid --root: want 1-128 characters of [A-Za-z0-9._-]');
  if (typeof repoIdentity !== 'string' || !repoIdentity) return refuse(2, 'bind-campaign-root needs --repo-identity or --repo-root');
  if (!hasExplicitSessionId()) return refuse(3, 'no session id in the environment; nothing bound');
  const target = writeTarget();
  if (target.refused) return refuse(3, `${target.reason} (source ${target.source}); nothing bound`);
  const file = target.file;
  const timeoutMs = Number(process.env.AUTOPILOT_SESSION_MODE_LOCK_TIMEOUT_MS) > 0
    ? Number(process.env.AUTOPILOT_SESSION_MODE_LOCK_TIMEOUT_MS) : PHASE_LOCK_TIMEOUT_MS;
  if (!fs.existsSync(file)) return refuse(3, 'no session marker for this session; nothing bound');
  let outcome = null;
  try {
    withWriteLock({ storeDir: markerDir(), lockFile: `${file}.lock`, name: 'session-mode marker', timeoutMs }, () => {
      let current;
      try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { outcome = refuse(3, 'session marker unreadable; nothing bound'); return; }
      if (!current || typeof current !== 'object' || Array.isArray(current)) { outcome = refuse(3, 'session marker malformed; nothing bound'); return; }
      if (current.session_id !== target.id) { outcome = refuse(3, 'session marker belongs to another session; nothing bound'); return; }
      const expires = Date.parse(current.expires_at);
      if (!Number.isFinite(expires) || expires <= now) { outcome = refuse(3, 'session marker expired; nothing bound'); return; }
      if (current.level !== 'l5' && current.level !== 'l6') { outcome = refuse(3, `session marker level ${current.level === null ? 'none' : current.level} is below l5; nothing bound`); return; }
      const markerIdentity = typeof current.repo_identity === 'string' && current.repo_identity
        ? current.repo_identity
        : (typeof current.repo_root === 'string' && path.isAbsolute(current.repo_root) ? markerRepoIdentity(current.repo_root) : null);
      if (!markerIdentity || markerIdentity !== repoIdentity) { outcome = refuse(3, 'session marker repository differs from the campaign repository; nothing bound'); return; }
      if (root === current.root_run_id) { outcome = { ok: true, changed: false, campaign_roots: Array.isArray(current.campaign_roots) ? current.campaign_roots : [] }; return; }
      const prior = Array.isArray(current.campaign_roots) ? current.campaign_roots.filter(isSafeCampaignRoot) : [];
      if (prior.length > 0 && prior[prior.length - 1] === root && prior.length === (current.campaign_roots || []).length) {
        outcome = { ok: true, changed: false, campaign_roots: prior };
        return;
      }
      const roots = [...prior.filter((r) => r !== root), root].slice(-CAMPAIGN_ROOTS_MAX);
      const next = { ...current, campaign_roots: roots };
      sweepExpiredMarkers(path.dirname(file), file); // best-effort: a marker write is a write; the sweep is bounded and protected
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
      fs.renameSync(tmp, file);
      outcome = { ok: true, changed: true, campaign_roots: roots };
    });
  } catch (error) {
    return refuse(1, `campaign root not bound: ${error.message}`);
  }
  return outcome || refuse(3, 'session marker unavailable; nothing bound');
}

function cmdBindCampaignRoot(args) {
  const target = writeTarget();
  if (target.refused) { process.stderr.write(refusalLine('bind-campaign-root', target)); return 3; }
  let repoIdentity = typeof args['repo-identity'] === 'string' ? args['repo-identity'] : '';
  if (!repoIdentity && typeof args['repo-root'] === 'string' && args['repo-root']) {
    try { repoIdentity = markerRepoIdentity(path.resolve(args['repo-root'])) || ''; } catch { repoIdentity = ''; }
  }
  const result = bindCampaignRoot({ root: args.root, repoIdentity });
  if (!result.ok) {
    process.stderr.write(`session-mode: bind-campaign-root: ${result.reason}\n`);
    return result.code;
  }
  process.stdout.write(`${JSON.stringify({ ok: true, changed: result.changed, marker_path: target.file, campaign_roots: result.campaign_roots })}\n`);
  return 0;
}

// The phase flag was removed in stage-graph P2b (plan §0.7). Hard usage error naming the replacement; no alias.
const PHASE_REMOVED_MESSAGE = '--phase was removed (stage-graph P2b): the marker no longer carries phase/phase_set_at. ' + // stage-vocab-allow
  'Use `node scripts/stage-advance.js --to <node> [--unit kind:i/N:label]` to record the work position';

// The one job-root rule (mods P1W W1f + PLAINROOT): explicit --root-run-id > AUTOPILOT_ROOT_RUN_ID (campaign / mission
// roots stay untouched) > a freshly minted `job-<ts>-<rand>`. Used by `set --level`, plain `set` and the SessionStart ensure.
function resolveJobRoot({ explicit = '', now = Date.now(), env = process.env } = {}) {
  return explicit || env.AUTOPILOT_ROOT_RUN_ID
    || `job-${Math.floor(now / 1000)}-${require('crypto').randomBytes(4).toString('hex')}`;
}

// A plain-session marker (level null): the per-session record without orchestrator mode. No Mission routing,
// no entry_level. root_run_id is decided by the caller through resolveJobRoot (every plain marker has a job root).
function buildPlainMarker({ sessionId, repoRoot, scope, now, ttlHours = DEFAULT_TTL_HOURS, rootRunId = null, parentSessionId = null }) {
  const marker = {
    session_id: sessionId,
    level: null,
    repo_root: repoRoot,
    started_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttlHours * 3600 * 1000).toISOString(),
    repo_identity: scope && scope.repo_identity ? scope.repo_identity : null,
    project_key: scope && scope.project_key ? scope.project_key : null,
    root_run_id: rootRunId || null,
  };
  // Identity hand-off step 3: a child session started by a dispatch rail records which session launched it.
  if (parentSessionId) marker.parent_session_id = parentSessionId;
  return marker;
}

function writeMarkerFile(file, marker) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  sweepExpiredMarkers(path.dirname(file), file);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`);
  fs.renameSync(tmp, file); // atomic on same fs
}

// Best-effort cleanup when a marker is written (the set path and its kin): the session-mode dir historically
// accumulated forever (a real host held 2,615 files, oldest from months ago, never cleaned), and the live mod
// re-stat'ed every marker it listed in an envelope on every poll, so the dead ones burned CPU for no reason.
// Remove the siblings whose `expires_at` is MORE than `graceMs` in the past (default: 24 h — the write-time
// behaviour, unchanged), or, when it is missing or unparsable, whose mtime is older than 7 days. The mtime
// fallback is the DEFAULT-grace rule only: at any other grace (reader-side, e.g. graceMs 0) a marker without a
// parsable expires_at is dead immediately, because every reader (readSessionRecord, runs-watch, dispatch)
// already sees it as nonexistent. Rules: at most `max` removals per call (default 500; max 0 = no cap) — the
// whole directory is always scanned, so the returned `remaining` (dead files the cap held back) is exact;
// never the protected file; never a name that does not end in `.json` (locks, tmp files, foreign files).
// EVERY removal goes through unlinkIfStillExpired below (the locked re-verification): the old read-then-unlink
// path is retired — a writeMarkerFile / ensurePlainMarker rename that lands on the same sid while we wait is
// re-read fresh under the lock and kept. Every error is ignored (a failed unlink is retried by the next sweep).
const SWEEP_MAX_REMOVALS = 500;
const SWEEP_EXPIRED_AFTER_MS = 24 * 3600 * 1000; // default grace: expires_at must be this far in the past
const SWEEP_MTIME_AFTER_MS = 7 * 24 * 3600 * 1000; // the fallback age when expires_at is missing or unparsable (default grace only)
const RESUME_GRACE_MS = 20 * 60 * 1000; // endSession's clamp: an l3–l6 marker without campaigns keeps this much resume time

// The one "is this file dead" rule for a given grace. parsable null/NaN = no parsable expires_at: at the default
// grace the mtime rule decides (legacy write-time behaviour, unchanged); at any other grace it is dead (reader-side).
function sweepDead({ parsable, mtimeMs, now, graceMs }) {
  if (parsable === null || Number.isNaN(parsable)) {
    return graceMs === SWEEP_EXPIRED_AFTER_MS
      ? (Number.isFinite(mtimeMs) && now - mtimeMs > SWEEP_MTIME_AFTER_MS)
      : true;
  }
  return now - parsable > graceMs;
}

// Read one candidate (outside any lock): its parsable expires_at and, only when unparsable (the mtime rule
// needs it, exactly like the legacy path), its mtime. Unreadable: parsable null, mtimeMs null when stat failed too.
function sweepProbe(file) {
  let parsable = null;
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    parsable = m && typeof m === 'object' ? Date.parse(m.expires_at) : NaN;
  } catch (_error) { /* unreadable: parsable stays null */ }
  let mtimeMs = null;
  if (parsable === null || Number.isNaN(parsable)) {
    try { mtimeMs = fs.statSync(file).mtimeMs; } catch (_error) { /* gone already */ }
  }
  return { parsable, mtimeMs };
}

// The one deletion path for every reader-side and CLI sweep (plan §5.A): take the per-marker write lock,
// re-read and re-verify the file is STILL dead under this grace, and only then unlink — so it never races a
// writeMarkerFile / ensurePlainMarker rename on the same sid (the recheck is what test "expired marker recheck
// preserves concurrent replacement" pins). -> true when a file was unlinked. Never throws: a lock timeout, a
// file that vanished, or a failed unlink simply means the next sweep tries again.
function unlinkIfStillExpired(file, now = Date.now(), graceMs = SWEEP_EXPIRED_AFTER_MS) {
  try {
    return withWriteLock({ storeDir: path.dirname(file), lockFile: `${file}.lock`, name: 'session-mode marker', timeoutMs: 2000 }, () => {
      if (!sweepDead({ ...sweepProbe(file), now, graceMs })) return false;
      fs.unlinkSync(file);
      return true;
    });
  } catch (_error) {
    return false;
  }
}

// -> { removed, remaining }: removed = unlinked this call; remaining = files that still satisfy this call's
// graceMs but were held back by the max cap (never live markers, the protected file, or the directory total).
function sweepExpiredMarkers(dir, protectFile, now = Date.now(), { max = SWEEP_MAX_REMOVALS, graceMs = SWEEP_EXPIRED_AFTER_MS } = {}) {
  const cap = max > 0 ? max : null; // max 0 = no cap (an explicit value, not a refusal)
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_error) { return { removed: 0, remaining: 0 }; }
  let removed = 0;
  let dead = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const p = path.join(dir, name);
    if (protectFile !== null && path.resolve(p) === path.resolve(protectFile)) continue;
    if (!sweepDead({ ...sweepProbe(p), now, graceMs })) continue;
    dead += 1;
    if (cap !== null && removed >= cap) continue; // the rest wait for the next sweep (or a reader)
    if (unlinkIfStillExpired(p, now, graceMs)) removed += 1;
  }
  return { removed, remaining: dead - removed };
}

// SessionEnd lifecycle (plan §5.A): the marker DIES with the session. Judged under the per-marker write lock
// (same lock as bindCampaignRoot / ensurePlainMarker) on a fresh read, in this order:
//   absent         no file for the sid (a second SessionEnd, or residue a kill -9 left for the sweep)
//   refused_parent the sid equals AUTOPILOT_PARENT_SESSION_ID: a child runner never deletes the session that
//                  launched it (3b rule 2, checked before any directory, lock or file is touched, like ensure)
//   mismatch       the file's session_id field names another session: not ours to destroy (left untouched)
//   removed        unlinked. Either the marker was already EXPIRED — expiry is judged BEFORE any retention
//                  rule, because an expired marker is "nonexistent" to every reader, so retention cannot save
//                  it (test 6a) — or it was a PLAIN marker (level null / absent: SessionStart's ensurePlainMarker
//                  rebuilds it on resume, so the file itself carries no state). An unreadable file of our own
//                  name is removed too: every reader already fails open on it, and the session that owns the
//                  name is ending (no live state can be lost).
//   kept_campaign  an unexpired marker with non-empty campaign_roots: the marker is the ONLY link from the
//                  session to the background campaign (src/status/runs-watch.js), so the file stays; it dies at
//                  expiry through any cleanup path (reader-side grace-0 unlink, the sweep, a later endSession).
//                  In practice the level is l5/l6 (only bind-campaign-root writes it, and only at l5/l6); the
//                  retention is level-agnostic so a malformed l3/l4 with roots is kept, not severed.
//   clamped        an unexpired l3–l6 marker without campaigns: the file is KEPT, but expires_at is rewritten
//                  in place to min(expires_at, now + RESUME_GRACE_MS) (20 minutes; no schema change) — an
//                  immediate resume or /clear still finds level, stage and root_run_id; an unresumed marker is
//                  collected 20 minutes later. (SessionStart's ensurePlainMarker then re-arms the full 24 h TTL.)
// Every judgment is re-verified under the lock against the file's own session_id. -> one of the six strings.
// Never throws.
function endSession(sessionId, { parentSessionId = process.env.AUTOPILOT_PARENT_SESSION_ID, now = Date.now(), dir = markerDir() } = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return 'absent';
  const parent = normalizeSessionId(typeof parentSessionId === 'string' ? parentSessionId.trim() : '');
  if (parent && parent === sid) return 'refused_parent';
  let dirOk = true;
  try { fs.statSync(dir); } catch (_error) { dirOk = false; }
  if (!dirOk) return 'absent';
  const file = path.join(dir, `${sid}.json`);
  let result = 'absent';
  try {
    withWriteLock({ storeDir: dir, lockFile: `${file}.lock`, name: 'session-mode marker', timeoutMs: PHASE_LOCK_TIMEOUT_MS }, () => {
      let m = null;
      try {
        m = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') { // unreadable marker of our own name: removed, see the header above
          try { fs.unlinkSync(file); } catch (_unlinkError) { /* gone or held: the sweep retries */ }
          result = 'removed';
        }
        return;
      }
      if (!m || typeof m !== 'object' || Array.isArray(m)) {
        try { fs.unlinkSync(file); } catch (_unlinkError) { /* ditto */ }
        result = 'removed';
        return;
      }
      if (m.session_id !== sid) { result = 'mismatch'; return; }
      const exp = Date.parse(m.expires_at);
      if (!Number.isFinite(exp) || exp <= now) { // expiry BEFORE retention: an expired marker is "nonexistent"
        try { fs.unlinkSync(file); } catch (_unlinkError) { /* ditto */ }
        result = 'removed';
        return;
      }
      if (Array.isArray(m.campaign_roots) && m.campaign_roots.length > 0) { result = 'kept_campaign'; return; }
      if (typeof m.level === 'string' && LEVELS.has(m.level)) {
        const clamped = Math.min(exp, now + RESUME_GRACE_MS);
        if (clamped !== exp) { // in-place rewrite, every other field byte-identical; no write-time sweep (hot path)
          const tmp = `${file}.tmp-${process.pid}`;
          fs.writeFileSync(tmp, `${JSON.stringify({ ...m, expires_at: new Date(clamped).toISOString() }, null, 2)}\n`);
          fs.renameSync(tmp, file);
        }
        result = 'clamped';
        return;
      }
      try { fs.unlinkSync(file); } catch (_unlinkError) { /* ditto */ } // plain marker (level null / absent)
      result = 'removed';
    });
  } catch (_error) {
    result = 'absent'; // lock timeout or dir trouble: fail open, nothing touched
  }
  return result;
}

// First-prompt refresh (plan §5.A): /clear fires SessionEnd (the l3–l6 marker is clamped to now + RESUME_GRACE_MS)
// but does NOT reliably re-fire SessionStart (unverified), so the first UserPromptSubmit does the resume refresh:
// re-extend a still-unexpired clamped l3–l6 marker to prompt time + 24 h, in place, under the same per-marker
// lock, keeping every other field (level, stage, root_run_id, …). Rules, all re-verified against the file's own
// session_id: an EXPIRED marker is never revived (the prompt had to arrive before the clamp's 20-minute expiry);
// a plain marker is not touched (SessionStart's ensurePlainMarker owns plain markers); a marker whose expiry is
// still beyond the resume grace is not touched (a running session's own TTL keeps its own algorithm — §8).
// -> 'absent' | 'mismatch' | 'unreadable' | 'expired' | 'refreshed' | 'untouched'. Never throws.
function refreshClampedMarkerOnUserPromptSubmit(sessionId, { now = Date.now(), dir = markerDir() } = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return 'absent';
  let dirOk = true;
  try { fs.statSync(dir); } catch (_error) { dirOk = false; }
  if (!dirOk) return 'absent';
  const file = path.join(dir, `${sid}.json`);
  let result = 'absent';
  try {
    withWriteLock({ storeDir: dir, lockFile: `${file}.lock`, name: 'session-mode marker', timeoutMs: 2000 }, () => {
      let m;
      try { m = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) { result = error.code === 'ENOENT' ? 'absent' : 'unreadable'; return; }
      if (!m || typeof m !== 'object' || Array.isArray(m)) { result = 'unreadable'; return; }
      if (m.session_id !== sid) { result = 'mismatch'; return; }
      const exp = Date.parse(m.expires_at);
      if (!Number.isFinite(exp) || exp <= now) { result = 'expired'; return; } // never revived
      if (typeof m.level !== 'string' || !LEVELS.has(m.level)) { result = 'untouched'; return; }
      if (exp > now + RESUME_GRACE_MS) { result = 'untouched'; return; }
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify({ ...m, expires_at: new Date(now + DEFAULT_TTL_HOURS * 3600 * 1000).toISOString() }, null, 2)}\n`);
      fs.renameSync(tmp, file);
      result = 'refreshed';
    });
  } catch (_error) {
    result = 'untouched'; // lock timeout: fail open, nothing touched
  }
  return result;
}

// SessionStart ensure (hooks/runs-watch-autostart.js). Rule: create a plain marker for `sessionId` ONLY when no
// unexpired marker of any kind exists for it; NEVER replace one (compact / resume / startup with a live l3-l6
// or plain marker keep every field). One in-place change IS allowed (plan §5.A): a live l3-l6 marker whose
// expires_at is inside the next 24 h gets its expires_at refreshed to now + 24 h (level, stage, root_run_id and
// every other field stay byte-identical) — this is what re-arms the full TTL after a clamped endSession
// (resume within the 20-minute grace) or a /clear (before the first prompt's refresh). Plain markers are NOT
// refreshed (their own write path owns their TTL). An EXPIRED marker (parseable, expires_at in the past) is
// replaced; an unreadable or malformed one is left untouched (not ours to destroy; fail-open). Takes the same
// <marker>.lock as the `set --size` init so a concurrent writer cannot interleave.
// -> 'created' | 'replaced_expired' | 'kept' (a live marker was kept; an l3-l6 one may have had its expiry
// refreshed in place) | 'kept_unreadable' | 'skipped' (no usable session id) | 'refused_parent' (3b: the id is the parent's).
// parentSessionId: the launching session's id, recorded only when sessionId equals childSessionId
// (AUTOPILOT_CHILD_SESSION_ID, the id the rail minted; dispatch-tree 3d). Only the SessionStart path reads AUTOPILOT_PARENT_SESSION_ID
// (exported by the rails onto the claude command line); `session-mode set` never does, so an explicit set cannot
// claim a parent. Ignored when it is empty or equals this session's own id.
function ensurePlainMarker({ sessionId, repoRoot, scope, now = Date.now(), dir = markerDir(), parentSessionId = process.env.AUTOPILOT_PARENT_SESSION_ID, childSessionId = process.env.AUTOPILOT_CHILD_SESSION_ID }) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return 'skipped';
  // 3b rule 2: a session id equal to the launching session's own is the PARENT's: never written from a child.
  // Checked before any directory, lock or file is touched.
  if (typeof parentSessionId === 'string' && parentSessionId.trim() && normalizeSessionId(parentSessionId.trim()) === sid) return 'refused_parent';
  // 3d rule 5: P is recorded as the parent only against the child id the launching rail minted (C). P alone is an
  // inherited environment (a tmux or shell started inside a child), not proof this session is that child.
  // Failure direction: no parent recorded, never a wrong one.
  const namedChild = typeof childSessionId === 'string' && childSessionId.trim() && normalizeSessionId(childSessionId.trim()) === sid;
  const parent = namedChild && typeof parentSessionId === 'string' && parentSessionId.trim() && parentSessionId.trim() !== sessionId
    ? parentSessionId.trim().slice(0, 128) : null;
  const file = path.join(dir, `${sid}.json`);
  let result = 'kept';
  fs.mkdirSync(dir, { recursive: true });
  withWriteLock({ storeDir: dir, lockFile: `${file}.lock`, name: 'session-mode marker', timeoutMs: 2000 }, () => {
    let state = 'absent';
    let liveMarker = null;
    let liveExp = NaN;
    try {
      const m = JSON.parse(fs.readFileSync(file, 'utf8'));
      const valid = m && typeof m === 'object' && !Array.isArray(m) && (m.level === null || LEVELS.has(m.level));
      const exp = valid ? Date.parse(m.expires_at) : NaN;
      state = !valid || !Number.isFinite(exp) ? 'unreadable' : (exp <= now ? 'expired' : 'live');
      if (state === 'live') { liveMarker = m; liveExp = exp; }
    } catch (error) {
      state = error.code === 'ENOENT' ? 'absent' : 'unreadable';
    }
    if (state === 'live') {
      // plan §5.A refresh: a live l3-l6 marker expiring before now + 24 h is re-armed in place. Direct atomic
      // write (no write-time sweep — this is the per-prompt-hot SessionStart path and must not grow with the
      // directory's residue). Plain markers keep their bytes.
      if (liveMarker && liveMarker.level !== null && LEVELS.has(liveMarker.level) && liveExp < now + DEFAULT_TTL_HOURS * 3600 * 1000) {
        const tmp = `${file}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, `${JSON.stringify({ ...liveMarker, expires_at: new Date(now + DEFAULT_TTL_HOURS * 3600 * 1000).toISOString() }, null, 2)}\n`);
        fs.renameSync(tmp, file);
      }
      result = 'kept';
      return;
    }
    if (state === 'unreadable') { result = 'kept_unreadable'; return; }
    const rootRunId = resolveJobRoot({ now });
    writeMarkerFile(file, buildPlainMarker({ sessionId: sid, repoRoot, scope, now, rootRunId, parentSessionId: parent }));
    result = state === 'expired' ? 'replaced_expired' : 'created';
  });
  return result;
}

// plan dispatch-tree step 3a: `ensure-child`, the SessionStart hook a dispatch rail hands its claude child with
// `--settings`. Reads ONLY the hook payload on stdin ({session_id, cwd}); writes a plain marker for that
// payload id alone, with parent_session_id from AUTOPILOT_PARENT_SESSION_ID (ensurePlainMarker's rule). Never
// touches another session's marker (the parent's file is not even opened); an existing marker is kept. Fail-open:
// always exit 0 with no stdout (SessionStart stdout becomes model context).
function cmdEnsureChild() {
  // BL-0174: every skip prints one stderr line `ensure-child: skipped (<code>): <why>`. The exit code stays 0.
  const skip = (code, why) => process.stderr.write(`session-mode ensure-child: skipped (${code}): ${why}\n`);
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (_error) { skip('payload_unreadable', 'stdin is not a JSON SessionStart payload'); return 0; }
  if (!payload || typeof payload !== 'object' || typeof payload.session_id !== 'string') {
    skip('no_session_id', 'payload carries no string session_id');
    return 0;
  }
  try {
    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
    const result = ensurePlainMarker({ sessionId: payload.session_id, repoRoot: cwd, scope: { repo_identity: null, project_key: null } });
    if (result === 'skipped') skip('empty_session_id', 'session_id normalizes to an empty id');
    else if (result === 'refused_parent') skip('child_is_parent', 'the payload session_id equals AUTOPILOT_PARENT_SESSION_ID; a child never writes the parent marker');
    else if (result === 'kept_unreadable') skip('marker_unreadable', 'an existing marker for this session is unreadable or malformed and was left untouched');
  } catch (error) {
    skip('write_failed', `marker not ensured: ${error.message}`);
  }
  return 0;
}

function cmdSetPlain(args) {
  const target = writeTarget({ explicitId: typeof args['session-id'] === 'string' ? args['session-id'] : undefined });
  if (target.refused) { process.stderr.write(refusalLine('set', target)); return 3; }
  // A plain `set` is a record, not an exit from orchestrator mode: it never replaces this session's unexpired
  // l3-l6 marker (that would drop an l5/l6 session's mode without its close evidence). `clear` is the exit.
  const liveRecord = readSessionRecord(target.id);
  const live = liveRecord && liveRecord.level !== null ? liveRecord : null;
  if (live) {
    process.stderr.write(
      `session-mode: refusing plain \`set\`: this session has an unexpired ${live.level} marker; ` +
      'run `clear` (with its close-evidence rules) to leave orchestrator mode first\n',
    );
    return 2;
  }
  const ttlHours = args['ttl-hours'] !== undefined ? Number(args['ttl-hours']) : DEFAULT_TTL_HOURS;
  if (!Number.isFinite(ttlHours) || ttlHours < 0) {
    process.stderr.write(`session-mode: invalid --ttl-hours "${args['ttl-hours']}"\n`);
    return 2;
  }
  const repoRoot = path.resolve(args['repo-root'] || gitToplevel());
  let scope = { repo_identity: null, project_key: null };
  try { scope = scopeFromCwd(repoRoot); } catch (_error) { /* fail-open: fields stay null */ }
  const explicitRoot = typeof args['root-run-id'] === 'string' && /^[A-Za-z0-9._-]+$/.test(args['root-run-id'])
    ? args['root-run-id'] : '';
  const marker = buildPlainMarker({
    sessionId: target.id,
    repoRoot,
    scope,
    now: Date.now(),
    ttlHours,
    rootRunId: resolveJobRoot({ explicit: explicitRoot, now: Date.now() }),
  });
  writeMarkerFile(target.file, marker);
  try { writeLivePointer(); } catch (_error) { /* fail-open: pointer is advisory for the mod */ }
  startProjectWatcher(marker, repoRoot);
  process.stdout.write(`${JSON.stringify({ ok: true, marker_path: target.file, ...marker }, null, 2)}\n`);
  return 0;
}

// ---- stage-graph P2a: size / urgent / bug / base_ref init fields (plan §2.9) --------------------------------
const SIZES = Object.freeze(['XS', 'S', 'M', 'L', 'XL']);
const INIT_FLAGS = ['size', 'urgent', 'bug', 'base-ref', 'new-task', 'fleet-task', 'refresh'];
const FLEET_TASK_ID_MAX = 64;
const STAGE_GRAPH_PATH = path.join(__dirname, '..', 'references', 'stage-graph.json');
function loadAtOrPastImplement() {
  try {
    const ids = JSON.parse(fs.readFileSync(STAGE_GRAPH_PATH, 'utf8')).node_ids;
    const idx = Array.isArray(ids) ? ids.indexOf('implement') : -1;
    if (idx >= 0) return new Set(ids.slice(idx));
  } catch { /* fall back to canonical nodes if graph file is absent */ }
  return new Set(['implement', 'verify', 'code-review', 'qc-gate', 'finish']);
}
const AT_OR_PAST_IMPLEMENT = loadAtOrPastImplement();
const GIT_OID_RE = /^[0-9a-f]{40,64}$/u;

// non-empty, no whitespace, at most 64 characters. null when the value is legal.
function fleetTaskIdError(raw) {
  const text = typeof raw === 'string' ? raw : '';
  if (typeof raw !== 'string' || text.length === 0 || /\s/u.test(text) || [...text].length > FLEET_TASK_ID_MAX) {
    const shown = raw === undefined ? '' : raw;
    return `invalid --fleet-task ${JSON.stringify(shown)} (want a non-empty id with no whitespace, at most ${FLEET_TASK_ID_MAX} characters)`;
  }
  return null;
}

function assignFleetTaskId(marker, args) {
  if (Object.prototype.hasOwnProperty.call(args, 'fleet-task')) marker.fleet_task_id = args['fleet-task'];
}

function derivePlanReceiptFromGit(repoRoot, commitRef, planPath) {
  const normPath = String(planPath || '').replace(/^\.\//, '').replace(/\\/g, '/');
  if (!normPath || normPath.startsWith('/') || normPath.split('/').includes('..')) return null;
  const cRes = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${commitRef}^{commit}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (cRes.status !== 0) return null;
  const commit = (cRes.stdout || '').trim();
  if (!GIT_OID_RE.test(commit)) return null;
  const bRes = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${commit}:${normPath}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (bRes.status !== 0) return null;
  const blobSha = (bRes.stdout || '').trim();
  if (!GIT_OID_RE.test(blobSha)) return null;
  const tRes = spawnSync('git', ['-C', repoRoot, 'cat-file', '-t', blobSha], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (tRes.status !== 0 || (tRes.stdout || '').trim() !== 'blob') return null;
  const catRes = spawnSync('git', ['-C', repoRoot, 'cat-file', 'blob', blobSha], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (catRes.status !== 0 || !Buffer.isBuffer(catRes.stdout)) return null;
  const planSha256 = crypto.createHash('sha256').update(catRes.stdout).digest('hex');
  return {
    path: normPath,
    commit,
    blob_sha: blobSha,
    plan_sha256: planSha256,
    recorded_at: new Date().toISOString(),
  };
}

function isReceiptBlobValid(repoRoot, receipt) {
  if (!receipt || typeof receipt !== 'object') return false;
  if (typeof receipt.blob_sha !== 'string' || !GIT_OID_RE.test(receipt.blob_sha)) return false;
  if (typeof receipt.plan_sha256 !== 'string' || !SHA256.test(receipt.plan_sha256)) return false;
  const tRes = spawnSync('git', ['-C', repoRoot, 'cat-file', '-t', receipt.blob_sha], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (tRes.status !== 0 || (tRes.stdout || '').trim() !== 'blob') return false;
  const catRes = spawnSync('git', ['-C', repoRoot, 'cat-file', 'blob', receipt.blob_sha], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (catRes.status !== 0 || !Buffer.isBuffer(catRes.stdout)) return false;
  return crypto.createHash('sha256').update(catRes.stdout).digest('hex') === receipt.plan_sha256;
}

function fetchTaskData(taskId) {
  const r = spawnSync(fleetTask.bin(), ['task', 'show', String(taskId), '--json'], {
    encoding: 'utf8',
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) {
    return { ok: false, reason: r.error.message || 'fleet spawn failed' };
  }
  if (r.status !== 0) {
    const detail = (r.stderr || '').trim().split('\n')[0];
    return { ok: false, reason: detail || `exit ${r.status}` };
  }
  let data;
  try {
    data = JSON.parse(r.stdout || '');
  } catch (err) {
    return { ok: false, reason: `unparseable JSON (${err.message})` };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.title !== 'string') {
    return { ok: false, reason: 'missing title field in fleet task JSON' };
  }
  return { ok: true, data };
}

function fetchAndResolveWorkOrder(taskId, repoRoot) {
  const t = fetchTaskData(taskId);
  if (!t.ok) return Object.assign({}, t, { hub_unreadable: true });
  return applyClassEscalation(resolveWorkOrderData(taskId, repoRoot, t.data), t.data);
}

// Class escalation (plan 2026-12-07-class-escalation §3): an escalated hub ticket is never below L, whatever Size it names.
function applyClassEscalation(res, data) {
  const esc = classEscalation.readEscalation(data);
  if (!esc.escalated) return res;
  const size = classEscalation.effectiveSize(res.wo_size, esc);
  const lifted = size !== res.wo_size;
  return Object.assign({}, res, {
    wo_size: size,
    wo_state: res.wo_state === 'unresolved' && !res.wo_size ? 'resolved' : res.wo_state,
    escalation: { class: esc.class, level: esc.level, reason: esc.reason, class_task_id: esc.class_task_id, measured_ok: esc.measured_ok, source: esc.source },
    stderr: [res.stderr, lifted ? `session-mode: class escalation (${esc.class || 'class_ticket'}): size raised to ${size}; trio plan, frozen plan loop, Measured baseline required\n` : null].filter(Boolean).join('') || null,
  });
}

// Plan: also travels in the task body (escalated class tickets carry it only there). Title wins; else the LAST body `Plan:` line
// (same convention as class-escalation's `Class:` line).
function lastBodyPlan(data) {
  let plan = null;
  for (const f of ['body', 'text', 'description', 'brief']) {
    if (typeof data[f] !== 'string') continue;
    for (const line of data[f].split(/\r?\n/)) {
      const p = workOrderPlan.parse(line).plan;
      if (p) plan = p;
    }
  }
  return plan;
}

function resolveWorkOrderData(taskId, repoRoot, data) {
  const parsed = workOrderPlan.parse(data.title);
  if (!parsed.plan) parsed.plan = lastBodyPlan(data);
  if (parsed.size === 'conflict') {
    return {
      ok: true,
      wo_size: null,
      wo_plan: null,
      wo_state: 'unresolved',
      plan_receipt: null,
      stderr: `session-mode: fleet task ${taskId}: conflicting Size lines in work order; stored wo_state: unresolved\n`,
    };
  }
  if (!parsed.size) {
    return {
      ok: true,
      wo_size: null,
      wo_plan: parsed.plan,
      wo_state: 'unresolved',
      plan_receipt: parsed.plan && typeof parsed.plan === 'object' ? derivePlanReceiptFromGit(repoRoot, parsed.plan.sha, parsed.plan.path) : null,
      stderr: `session-mode: fleet task ${taskId}: no Size in work order; stored wo_state: unresolved\n`,
    };
  }
  if (parsed.plan && typeof parsed.plan === 'object') {
    const receipt = derivePlanReceiptFromGit(repoRoot, parsed.plan.sha, parsed.plan.path);
    if (!receipt) {
      return {
        ok: true,
        wo_size: parsed.size,
        wo_plan: parsed.plan,
        wo_state: 'unresolved',
        plan_receipt: null,
        stderr: `session-mode: fleet task ${taskId}: Plan ${parsed.plan.path}@${parsed.plan.sha} did not resolve in git; stored wo_state: unresolved\n`,
      };
    }
    return {
      ok: true,
      wo_size: parsed.size,
      wo_plan: parsed.plan,
      wo_state: 'resolved',
      plan_receipt: receipt,
      stderr: null,
    };
  }
  return {
    ok: true,
    wo_size: parsed.size,
    wo_plan: parsed.plan,
    wo_state: 'resolved',
    plan_receipt: null,
    stderr: null,
  };
}

function resolvePrefetchedWorkOrder(taskId, rawWoSize, rawWoPlan, repoRoot) {
  if (!SIZES.includes(rawWoSize)) {
    return {
      ok: true,
      wo_size: null,
      wo_plan: null,
      wo_state: 'unresolved',
      plan_receipt: null,
      stderr: `session-mode: fleet task ${taskId}: invalid or missing --wo-size; stored wo_state: unresolved\n`,
    };
  }
  let parsedPlan = null;
  if (rawWoPlan !== undefined && rawWoPlan !== null && rawWoPlan !== '') {
    parsedPlan = typeof rawWoPlan === 'string' ? workOrderPlan.parse(`Plan: ${rawWoPlan}`).plan : null;
    if (!parsedPlan) {
      return {
        ok: true,
        wo_size: rawWoSize,
        wo_plan: null,
        wo_state: 'unresolved',
        plan_receipt: null,
        stderr: `session-mode: fleet task ${taskId}: invalid --wo-plan "${rawWoPlan}"; stored wo_state: unresolved\n`,
      };
    }
  }
  if (parsedPlan && typeof parsedPlan === 'object') {
    const receipt = derivePlanReceiptFromGit(repoRoot, parsedPlan.sha, parsedPlan.path);
    if (!receipt) {
      return {
        ok: true,
        wo_size: rawWoSize,
        wo_plan: parsedPlan,
        wo_state: 'unresolved',
        plan_receipt: null,
        stderr: `session-mode: fleet task ${taskId}: Plan ${parsedPlan.path}@${parsedPlan.sha} did not resolve in git; stored wo_state: unresolved\n`,
      };
    }
    return {
      ok: true,
      wo_size: rawWoSize,
      wo_plan: parsedPlan,
      wo_state: 'resolved',
      plan_receipt: receipt,
      stderr: null,
    };
  }
  return {
    ok: true,
    wo_size: rawWoSize,
    wo_plan: parsedPlan,
    wo_state: 'resolved',
    plan_receipt: null,
    stderr: null,
  };
}

function resolveWorkOrderForSet(args, taskId, repoRoot) {
  if (!taskId) return null;
  if (Object.prototype.hasOwnProperty.call(args, 'wo-size')) {
    const res = resolvePrefetchedWorkOrder(taskId, args['wo-size'], args['wo-plan'], repoRoot);
    // Always re-read the hub class facts so an escalated ticket cannot bypass the L floor / baseline gate.
    // Hub unreadable: fail closed (PM ruling 01M97VYVM5, option B); no caller hint is trusted. The marker keeps
    // wo_hub_unreadable so hooks/work-order-adopt.js re-judges it once the hub answers again.
    const t = fetchTaskData(taskId);
    if (t.ok) return applyClassEscalation(res, t.data);
    return { ok: false, reason: `class facts unverifiable: ${t.reason}`, hub_unreadable: true };
  }
  return fetchAndResolveWorkOrder(taskId, repoRoot);
}

function applyWorkOrderToMarker(marker, taskId, fetchRes, prior, repoRoot) {
  const nowIso = new Date().toISOString();
  const sameTask = Boolean(prior && prior.wo_task === taskId);
  marker.fleet_task_id = taskId;

  if (!fetchRes.ok) {
    if (sameTask && prior.wo_state === 'resolved') {
      marker.wo_task = prior.wo_task;
      marker.wo_size = prior.wo_size;
      marker.wo_plan = prior.wo_plan;
      marker.wo_state = 'resolved';
      delete marker.wo_hub_unreadable;
      if (prior.wo_escalation) marker.wo_escalation = prior.wo_escalation;
      else delete marker.wo_escalation;
      marker.wo_fetched_at = prior.wo_fetched_at;
      if (prior.plan_receipt) marker.plan_receipt = prior.plan_receipt;
      else delete marker.plan_receipt;
      return `session-mode: fleet task ${taskId} fetch failed (${fetchRes.reason}); keeping previously resolved work order\n`;
    }
    marker.wo_task = taskId;
    marker.wo_size = null;
    marker.wo_plan = null;
    marker.wo_state = 'unresolved';
    marker.wo_fetched_at = nowIso;
    if (fetchRes.hub_unreadable) marker.wo_hub_unreadable = true;
    else delete marker.wo_hub_unreadable;
    delete marker.wo_escalation;
    delete marker.plan_receipt;
    return `session-mode: fleet task ${taskId} fetch failed (${fetchRes.reason}); stored wo_state: unresolved\n`;
  }

  delete marker.wo_hub_unreadable;
  marker.wo_task = taskId;
  marker.wo_size = fetchRes.wo_size;
  marker.wo_plan = fetchRes.wo_plan;
  marker.wo_state = fetchRes.wo_state;
  if (fetchRes.escalation) marker.wo_escalation = fetchRes.escalation;
  else delete marker.wo_escalation;
  marker.wo_fetched_at = nowIso;

  if (fetchRes.plan_receipt) {
    marker.plan_receipt = fetchRes.plan_receipt;
  } else if (fetchRes.wo_state === 'resolved' && sameTask && fetchRes.wo_plan === 'plan-first' && prior.wo_plan === 'plan-first' && prior.plan_receipt) {
    marker.plan_receipt = prior.plan_receipt;
  } else {
    delete marker.plan_receipt;
  }

  // Raise marker size whenever the work order states a valid Size, even if Plan resolution
  // left wo_state unresolved, so pre-implement stage-advance calls (e.g. --to plan) know the graph.
  if (SIZES.includes(marker.wo_size)) {
    const woIdx = SIZES.indexOf(marker.wo_size);
    const curIdx = SIZES.includes(marker.size) ? SIZES.indexOf(marker.size) : -1;
    if (woIdx > curIdx) {
      marker.size = marker.wo_size;
    }
    if (workOrderPlan.isMPlus(marker.wo_size) && typeof marker.stage === 'string' && AT_OR_PAST_IMPLEMENT.has(marker.stage)) {
      if (marker.wo_state !== 'resolved' || !isReceiptBlobValid(repoRoot, marker.plan_receipt)) {
        const oldStage = marker.stage;
        marker.stage = 'plan';
        marker.stage_set_at = nowIso;
        const resetMsg = `session-mode: fleet task ${taskId} requires a valid plan receipt for ${marker.wo_size}; stage reset from ${oldStage} to plan\n`;
        return fetchRes.stderr ? `${fetchRes.stderr}${resetMsg}` : resetMsg;
      }
    }
  }
  return fetchRes.stderr || null;
}

function sizeFloorError(requestedSize, woTask, woSize) {
  if (!requestedSize || !SIZES.includes(woSize)) return null;
  if (SIZES.indexOf(requestedSize) < SIZES.indexOf(woSize)) {
    return `refusing --size ${requestedSize}: resolved work order (${woTask}) requires at least ${woSize}`;
  }
  return null;
}
const BASE_REF_SHA = /^[0-9a-f]{7,64}$/u;
// Default-branch pairs, same order as scripts/resolve-review-loop.sh probe_diff_bytes (develop, then main), then
// master. Each local branch is paired with its origin/* spelling so a stale local branch never wins over a newer
// remote-tracking ref (worktree-placement plan D6). No fetch: whatever the refs say now.
const DEFAULT_BRANCH_PAIRS = Object.freeze([['develop', 'origin/develop'], ['main', 'origin/main'], ['master', 'origin/master']]);
const DEFAULT_BRANCHES = Object.freeze(DEFAULT_BRANCH_PAIRS.flat());

function mergeBaseWithHead(repoRoot, ref) {
  try {
    const sha = execFileSync('git', ['-C', repoRoot, 'merge-base', 'HEAD', ref], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return BASE_REF_SHA.test(sha) ? sha : null;
  } catch (_error) { return null; }
}

function isAncestor(repoRoot, older, newer) {
  try {
    execFileSync('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', older, newer], { stdio: 'ignore' });
    return true;
  } catch (_error) { return false; }
}

// The merge-base of HEAD and the newer branch of the first pair with a branch sharing history with HEAD; null when
// none does. Both qualify: remote an ancestor of local (local ahead or equal) => local; local behind or diverged =>
// remote (the integration target).
function defaultBaseRef(repoRoot) {
  for (const [local, remote] of DEFAULT_BRANCH_PAIRS) {
    const localBase = mergeBaseWithHead(repoRoot, local);
    const remoteBase = mergeBaseWithHead(repoRoot, remote);
    if (localBase && remoteBase) return isAncestor(repoRoot, remote, local) ? localBase : remoteBase;
    if (localBase || remoteBase) return localBase || remoteBase;
  }
  return null;
}

// A set run from a linked worktree of the marker's repository moves repo_root there, so E1 and the rails measure
// where the session works (worktree-placement plan D5); a cwd in another repository leaves it.
function followRepoRoot(marker, repoRoot) {
  if (typeof marker.repo_root !== 'string' || marker.repo_root === repoRoot) return;
  let want = typeof marker.repo_identity === 'string' && marker.repo_identity ? marker.repo_identity : null;
  let have = null;
  try {
    if (!want && path.isAbsolute(marker.repo_root)) want = markerRepoIdentity(marker.repo_root);
    have = scopeFromCwd(repoRoot).repo_identity;
  } catch (_error) { return; }
  if (want && have === want) marker.repo_root = repoRoot;
}

// `set --new-task` in a linked worktree whose directory name and branch share no word: the worktree is probably
// being reused for an unrelated task. Advisory only (references/worktree-placement.md); never changes the exit code.
const GENERIC_TASK_TOKENS = new Set(['feat', 'fix', 'hotfix', 'worktree', 'agent', 'wip']);
function taskTokens(text) {
  return new Set(text.toLowerCase().split(/[-_/.]+/).filter((t) => t && !GENERIC_TASK_TOKENS.has(t) && !/^\d+$/.test(t)));
}
function newTaskAdvisory(repoRoot) {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
  let branch;
  try {
    const gitDir = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-dir'], opts).trim();
    const commonDir = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'], opts).trim();
    if (gitDir === commonDir) return null; // the main checkout
    branch = execFileSync('git', ['-C', repoRoot, 'symbolic-ref', '--short', '-q', 'HEAD'], opts).trim();
  } catch (_error) { return null; } // detached HEAD, or not a repository
  const dir = path.basename(repoRoot);
  const fromDir = taskTokens(dir);
  const fromBranch = taskTokens(branch);
  if (fromDir.size === 0 || fromBranch.size === 0 || [...fromDir].some((t) => fromBranch.has(t))) return null;
  return `worktree ${dir} is on branch ${branch}, which shares no word with it — open a fresh worktree for a new task (references/worktree-placement.md)`;
}

// Fields `set --new-task` drops from a live marker: the stage-advance position plus the task-scoped init and work-order fields.
const NEW_TASK_CLEARED = Object.freeze([
  'stage', 'stage_set_at', 'unit', 'review_families', 'high_risk', 'coarse_stage',
  'size', 'urgent', 'bug', 'base_ref',
  'fleet_task_id', 'wo_task', 'wo_size', 'wo_plan', 'wo_state', 'wo_escalation', 'wo_fetched_at', 'plan_receipt',
]);

function hasInitFlags(args) {
  return INIT_FLAGS.some((k) => Object.prototype.hasOwnProperty.call(args, k));
}

function parseInit(args) {
  const init = {};
  if (Object.prototype.hasOwnProperty.call(args, 'size')) {
    if (!SIZES.includes(args.size)) return { error: `invalid --size "${args.size}" (want ${SIZES.join('|')})` };
    init.size = args.size;
  }
  if (args.urgent === true) init.urgent = true;
  if (args.bug === true) init.bug = true;
  if (Object.prototype.hasOwnProperty.call(args, 'base-ref')) {
    if (typeof args['base-ref'] !== 'string' || !BASE_REF_SHA.test(args['base-ref'])) {
      return { error: `invalid --base-ref "${args['base-ref']}" (want a 7-64 char lowercase hex commit sha)` };
    }
    init.baseRef = args['base-ref'];
  }
  return { init };
}

// Merge the init fields into `marker` (mutates). `prior` is the marker being merged into (null on create):
// urgent/bug only ever turn ON; base_ref survives a merge unless --base-ref is given (a size bump must not
// move the diff base); a missing base_ref is derived once and stderr says so when it cannot be.
function applyInitFields(marker, init, repoRoot, prior) {
  if (init.size) marker.size = init.size;
  if (init.urgent) marker.urgent = true;
  else if (typeof marker.urgent !== 'boolean') marker.urgent = false;
  if (init.bug) marker.bug = true;
  else if (typeof marker.bug !== 'boolean') marker.bug = false;
  if (init.baseRef) marker.base_ref = init.baseRef;
  else if (!prior || typeof prior.base_ref !== 'string') {
    marker.base_ref = defaultBaseRef(repoRoot);
    if (marker.base_ref === null) {
      process.stderr.write(
        `session-mode: could not derive base_ref (merge-base of HEAD with ${DEFAULT_BRANCHES.join('|')} failed in ${repoRoot}); ` +
        'stored base_ref: null (the size-bump check is skipped until one is set with --base-ref)\n',
      );
    }
  }
  return marker;
}

// `set --size/--urgent/--bug/--base-ref` without an orchestrator level: create-if-absent
// (plain marker, level null) / merge-if-present (level and every other field preserved), under the marker
// lock + atomic rename. --size is upward-only against an existing marker's size.
function cmdSetInit(args) {
  const target = writeTarget({ explicitId: typeof args['session-id'] === 'string' ? args['session-id'] : undefined });
  if (target.refused) { process.stderr.write(refusalLine('set', target)); return 3; }
  const parsed = parseInit(args);
  if (parsed.error) { process.stderr.write(`session-mode: ${parsed.error}\n`); return 2; }
  const { init } = parsed;
  const newTask = args['new-task'] === true;
  const hasFleetTaskArg = Object.prototype.hasOwnProperty.call(args, 'fleet-task');
  const existingSnapshot = readSessionRecord(target.id);
  const effectiveTaskId = hasFleetTaskArg
    ? args['fleet-task']
    : (args.refresh === true && !newTask ? (existingSnapshot && existingSnapshot.fleet_task_id) : null);
  if (args.refresh === true && !effectiveTaskId) {
    process.stderr.write('session-mode: --refresh requires --fleet-task <id> or an existing fleet_task_id on the marker\n');
    return 2;
  }
  const ttlHours = args['ttl-hours'] !== undefined ? Number(args['ttl-hours']) : DEFAULT_TTL_HOURS;
  if (!Number.isFinite(ttlHours) || ttlHours < 0) {
    process.stderr.write(`session-mode: invalid --ttl-hours "${args['ttl-hours']}"\n`);
    return 2;
  }
  const repoRoot = path.resolve(args['repo-root'] || gitToplevel());
  const fetchRes = resolveWorkOrderForSet(args, effectiveTaskId, repoRoot);
  const timeoutMs = Number(process.env.AUTOPILOT_SESSION_MODE_LOCK_TIMEOUT_MS) > 0
    ? Number(process.env.AUTOPILOT_SESSION_MODE_LOCK_TIMEOUT_MS) : PHASE_LOCK_TIMEOUT_MS;
  const file = target.file;
  fs.mkdirSync(markerDir(), { recursive: true });
  let result = null; // { marker, created, woStderr } | { refusal }
  try {
    withWriteLock({ storeDir: markerDir(), lockFile: `${file}.lock`, name: 'session-mode marker', timeoutMs }, () => {
      const current = readSessionRecord(target.id);
      if (current && newTask) {
        const asked = args.level === 'none' ? null : args.level; // none means a plain (level null) session
        if (asked !== undefined && asked !== current.level) {
          result = { refusal: `refusing --new-task with --level ${asked === null ? 'none' : asked}: the live marker is level ${current.level}; --new-task keeps the level` };
          return;
        }
        if (effectiveTaskId && fetchRes && fetchRes.ok && fetchRes.wo_state === 'resolved') {
          const floorErr = sizeFloorError(init.size, effectiveTaskId, fetchRes.wo_size);
          if (floorErr) { result = { refusal: floorErr }; return; }
        }
        const seqPrev = Number.isInteger(current.task_seq) && current.task_seq >= 1 ? current.task_seq
          : (current.size !== undefined || current.stage !== undefined ? 1 : 0);
        if (typeof current.stage === 'string' && current.stage !== 'finish') {
          process.stderr.write(`session-mode: --new-task: the previous task (#${seqPrev || 1}) was at stage ${current.stage}, not finish; its stage walk is discarded\n`);
        }
        const next = { ...current };
        for (const k of NEW_TASK_CLEARED) delete next[k];
        followRepoRoot(next, repoRoot);
        applyInitFields(next, init, next.repo_root || repoRoot, null);
        let woStderr = null;
        if (effectiveTaskId) {
          woStderr = applyWorkOrderToMarker(next, effectiveTaskId, fetchRes, null, next.repo_root || repoRoot);
        } else {
          assignFleetTaskId(next, args);
        }
        next.task_seq = seqPrev + 1;
        next.task_started_at = new Date().toISOString();
        writeMarkerFile(file, next);
        result = { marker: next, created: false, woStderr };
        return;
      }
      if (current) {
        if (init.size && SIZES.includes(current.size) && SIZES.indexOf(init.size) < SIZES.indexOf(current.size)) {
          result = { refusal: `refusing --size ${init.size}: the marker is already ${current.size} and size only moves up (XS<S<M<L<XL)` };
          return;
        }
        if (!effectiveTaskId && current.wo_state === 'resolved') {
          const floorErr = sizeFloorError(init.size, current.wo_task, current.wo_size);
          if (floorErr) { result = { refusal: floorErr }; return; }
        }
        if (effectiveTaskId && fetchRes && fetchRes.ok && fetchRes.wo_state === 'resolved') {
          const floorErr = sizeFloorError(init.size, effectiveTaskId, fetchRes.wo_size);
          if (floorErr) { result = { refusal: floorErr }; return; }
        }
        const next = { ...current };
        followRepoRoot(next, repoRoot);
        applyInitFields(next, init, next.repo_root || repoRoot, current);
        let woStderr = null;
        if (effectiveTaskId) {
          woStderr = applyWorkOrderToMarker(next, effectiveTaskId, fetchRes, current, next.repo_root || repoRoot);
        } else {
          assignFleetTaskId(next, args);
        }
        writeMarkerFile(file, next);
        result = { marker: next, created: false, woStderr };
        return;
      }
      if (newTask && args.level !== undefined && args.level !== "none") {
        result = { refusal: `refusing --new-task with --level ${args.level}: no live marker to keep the level of (run set --level ${args.level} first)` };
        return;
      }
      if (effectiveTaskId && fetchRes && fetchRes.ok && fetchRes.wo_state === 'resolved') {
        const floorErr = sizeFloorError(init.size, effectiveTaskId, fetchRes.wo_size);
        if (floorErr) { result = { refusal: floorErr }; return; }
      }
      let scope = { repo_identity: null, project_key: null };
      try { scope = scopeFromCwd(repoRoot); } catch (_error) { /* fail-open: fields stay null */ }
      const now = Date.now();
      const explicitRoot = typeof args['root-run-id'] === 'string' && /^[A-Za-z0-9._-]+$/.test(args['root-run-id'])
        ? args['root-run-id'] : '';
      const marker = applyInitFields(buildPlainMarker({
        sessionId: target.id, repoRoot, scope, now, ttlHours,
        rootRunId: resolveJobRoot({ explicit: explicitRoot, now }),
      }), init, repoRoot, null);
      let woStderr = null;
      if (effectiveTaskId) {
        woStderr = applyWorkOrderToMarker(marker, effectiveTaskId, fetchRes, null, repoRoot);
      } else {
        assignFleetTaskId(marker, args);
      }
      if (newTask) { marker.task_seq = 1; marker.task_started_at = new Date(now).toISOString(); }
      writeMarkerFile(file, marker);
      result = { marker, created: true, woStderr };
    });
  } catch (error) {
    process.stderr.write(`session-mode: marker not written: ${error.message}\n`);
    return 1;
  }
  if (!result) { process.stderr.write('session-mode: marker not written\n'); return 1; }
  if (result.refusal) { process.stderr.write(`session-mode: ${result.refusal}\n`); return 2; }
  if (result.woStderr) process.stderr.write(result.woStderr);
  if (newTask) {
    const advisory = newTaskAdvisory(repoRoot);
    if (advisory) process.stderr.write(`session-mode: ${advisory}\n`);
  }
  if (result.created) {
    try { writeLivePointer(); } catch (_error) { /* fail-open: pointer is advisory for the mod */ }
    startProjectWatcher(result.marker, result.marker.repo_root);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, marker_path: file, ...result.marker }, null, 2)}\n`);
  return 0;
}

function cmdSet(args) {
  const hasLevel = Object.prototype.hasOwnProperty.call(args, 'level');
  if (Object.prototype.hasOwnProperty.call(args, 'phase')) {
    process.stderr.write(`session-mode: ${PHASE_REMOVED_MESSAGE}\n`);
    return 2;
  }
  if (Object.prototype.hasOwnProperty.call(args, 'fleet-task')) {
    const fleetErr = fleetTaskIdError(args['fleet-task']);
    if (fleetErr) { process.stderr.write(`session-mode: ${fleetErr}\n`); return 2; }
  }
  // Stage-graph P2a: size/urgent/bug/base-ref without an orchestrator level is the create-or-merge init
  // (an existing marker keeps its level).
  if (args['new-task'] === true) return cmdSetInit(args); // --level, if any, is checked there against the live marker
  if ((!hasLevel || args.level === 'none') && hasInitFlags(args)) return cmdSetInit(args);
  if (!hasLevel || args.level === 'none') return cmdSetPlain(args);
  const target = writeTarget({ explicitId: typeof args['session-id'] === 'string' ? args['session-id'] : undefined });
  if (target.refused) { process.stderr.write(refusalLine('set', target)); return 3; }
  const level = args.level;
  const initParsed = parseInit(args);
  if (initParsed.error) {
    process.stderr.write(`session-mode: ${initParsed.error}\n`);
    return 2;
  }
  if (!LEVELS.has(level)) {
    process.stderr.write(`session-mode: invalid --level "${level}" (want l3|l4|l5|l6, or none for a plain session)\n`);
    return 2;
  }
  const ttlHours = args['ttl-hours'] !== undefined ? Number(args['ttl-hours']) : DEFAULT_TTL_HOURS;
  if (!Number.isFinite(ttlHours) || ttlHours < 0) {
    process.stderr.write(`session-mode: invalid --ttl-hours "${args['ttl-hours']}"\n`);
    return 2;
  }
  const repoRoot = path.resolve(args['repo-root'] || gitToplevel());
  const prior = readSessionRecord(target.id);
  const hasFleetTaskArg = Object.prototype.hasOwnProperty.call(args, 'fleet-task');
  const effectiveTaskId = hasFleetTaskArg
    ? args['fleet-task']
    : (args.refresh === true ? (prior && prior.fleet_task_id) : null);
  if (args.refresh === true && !effectiveTaskId) {
    process.stderr.write('session-mode: --refresh requires --fleet-task <id> or an existing fleet_task_id on the marker\n');
    return 2;
  }
  const fetchRes = resolveWorkOrderForSet(args, effectiveTaskId, repoRoot);
  if (effectiveTaskId && fetchRes && fetchRes.ok && fetchRes.wo_state === 'resolved') {
    const floorErr = sizeFloorError(initParsed.init.size, effectiveTaskId, fetchRes.wo_size);
    if (floorErr) { process.stderr.write(`session-mode: ${floorErr}\n`); return 2; }
  }
  const hasPriorFleetTask = !effectiveTaskId && prior && typeof prior.fleet_task_id === 'string' && prior.fleet_task_id.length > 0;
  if (hasPriorFleetTask && prior.wo_state === 'resolved') {
    const floorErr = sizeFloorError(initParsed.init.size, prior.wo_task || prior.fleet_task_id, prior.wo_size);
    if (floorErr) { process.stderr.write(`session-mode: ${floorErr}\n`); return 2; }
  }
  let missionRouting;
  try {
    missionRouting = admitMissionRouting({
      repoRoot,
      entryLevel: args['entry-level'] || level,
      fallback: args.fallback || 'none',
      markerFile: target.file,
      // Ordinary production: no allowTestCallerEvidence; registry-only evidence.
    });
  } catch (error) {
    process.stderr.write(`session-mode: Mission routing rejected: ${error.message}\n`);
    return 2;
  }
  if (missionRouting.route.effective_level !== level) {
    process.stderr.write(
      `session-mode: --level ${level} disagrees with Mission route effective level ` +
      `${missionRouting.route.effective_level}\n`,
    );
    return 2;
  }
  // Surface ordinary zero-spend no-op adoption on the marker for consumers.
  const now = Date.now();
  const marker = {
    session_id: target.id,
    level,
    repo_root: repoRoot,
    started_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttlHours * 3600 * 1000).toISOString(),
  };
  // Additive scope fields (mods plan §2.8 write (2)); null when identity cannot be derived.
  let scope = { repo_identity: null, project_key: null };
  try { scope = scopeFromCwd(repoRoot); } catch (_error) { /* fail-open: fields stay null */ }
  marker.repo_identity = scope.repo_identity;
  marker.project_key = scope.project_key;
  // Job root (mods P1W W1f): explicit --root-run-id > AUTOPILOT_ROOT_RUN_ID (campaign/mission roots
  // stay untouched) > a freshly minted `job-<ts>-<rand>`. The dispatch rails read it back via
  // `session-mode.js root` so ad-hoc dispatches from one session share one lineage root.
  const explicitRoot = typeof args['root-run-id'] === 'string' && /^[A-Za-z0-9._-]+$/.test(args['root-run-id'])
    ? args['root-run-id'] : '';
  marker.root_run_id = resolveJobRoot({ explicit: explicitRoot, now });
  if (missionRouting.status !== 'LEGACY') {
    marker.entry_level = missionRouting.route.entry_level;
    marker.fallback_reason = missionRouting.route.fallback_reason;
    // mission_routing shape is frozen for verifyMissionRoutingProjection exactKeys.
    marker.mission_routing = {
      status: missionRouting.status,
      admitted: missionRouting.admitted,
      would_block: missionRouting.would_block,
      prior_marker_status: missionRouting.marker.status,
      admission: missionRouting.admission,
    };
    // Ordinary zero-spend no-op surface — sibling of mission_routing, not inside it.
    //
    // Emitted ONLY when there is an admission to bind it to. `admitMissionRouting`
    // returns `admission: null` on the SHADOW routing-failure path (shadow mode is
    // deliberately observe-only: mission-routing-admission.js throws under
    // `enforce` but returns a non-fatal `shadowFailure` otherwise). Dereferencing
    // `admission.admission_digest` there turned that deliberately-non-blocking
    // outcome into a hard TypeError that wrote no marker at all — strictly worse
    // than `off` mode. Omitting the surface is the correct degradation, not a
    // silent loss: `mission_noop` is optional to `verifyMissionRoutingProjection`
    // (hasOwnProperty-gated), and that verifier already rejects any marker whose
    // routing is not a READY/admitted/non-blocking admission — so a SHADOW marker
    // could never have supplied a usable no-op set anyway. Fabricating a digest
    // over a non-existent admission would be the only alternative, and that would
    // assert provenance nothing produced.
    // Oracle (incl. the negative control that keeps this from degrading into
    // "never emit mission_noop"): hooks/tests/session-mode.test.sh cases 11-12.
    if (missionRouting.admission) {
      const noopBody = {
        schema_version: 1,
        artifact_type: 'mission_noop_adoption_set',
        admission_digest: missionRouting.admission.admission_digest,
        noop_adoptions: Array.isArray(missionRouting.noop_adoptions)
          ? missionRouting.noop_adoptions : [],
        noop_short_circuit: missionRouting.noop_short_circuit === true,
        dispatcher_called: missionRouting.dispatcher_called,
        mutation_attempts: missionRouting.mutation_attempts,
        gate_attempts: missionRouting.gate_attempts,
        resources_created: missionRouting.resources_created,
      };
      marker.mission_noop = {
        ...noopBody,
        digest: canonicalDigest(noopBody),
      };
    }
  }
  if (hasInitFlags(args)) applyInitFields(marker, initParsed.init, repoRoot, null);
  let woStderr = null;
  if (effectiveTaskId) {
    woStderr = applyWorkOrderToMarker(marker, effectiveTaskId, fetchRes, prior, repoRoot);
  } else if (hasPriorFleetTask) {
    marker.fleet_task_id = prior.fleet_task_id;
    for (const key of ['wo_task', 'wo_size', 'wo_plan', 'wo_state', 'wo_escalation', 'wo_fetched_at']) {
      if (prior[key] !== undefined) marker[key] = prior[key];
    }
    if (prior.plan_receipt && typeof prior.plan_receipt === 'object') {
      marker.plan_receipt = prior.plan_receipt;
    }
    if (SIZES.includes(marker.wo_size)) {
      const woIdx = SIZES.indexOf(marker.wo_size);
      const curIdx = SIZES.includes(marker.size) ? SIZES.indexOf(marker.size) : -1;
      if (woIdx > curIdx) marker.size = marker.wo_size;
    }
  } else {
    assignFleetTaskId(marker, args);
  }
  fs.mkdirSync(markerDir(), { recursive: true });
  sweepExpiredMarkers(markerDir(), target.file); // best-effort: the dead markers this write would leave behind
  const tmp = `${target.file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`);
  fs.renameSync(tmp, target.file); // atomic on same fs
  try { writeLivePointer(); } catch (_error) { /* fail-open: pointer is advisory for the mod */ }
  startProjectWatcher(marker, repoRoot);
  if (woStderr) process.stderr.write(woStderr);
  process.stdout.write(`${JSON.stringify({ ok: true, marker_path: target.file, ...marker }, null, 2)}\n`);
  if (marker.level === 'l5' || marker.level === 'l6') {
    process.stderr.write(`session-mode: ${marker.level} marker set — non-strict dispatch (dispatch-author/consult/plan-review seats) is refused while it is live. ${MASK_LINE}\n`);
  }
  return 0;
}

// One source for repo identity: scopeFromCwd() (task-runtime.js repoIdentity underneath). The former
// inline copy ran the same `git -C <dir> rev-parse --path-format=absolute --git-common-dir` + realpath,
// so main worktree, linked worktree and symlinked cwd derive identical values (pinned by
// hooks/tests/session-mode-watcher.test.sh); null for a non-repo directory.
function markerRepoIdentity(repoRoot) {
  return scopeFromCwd(repoRoot).repo_identity;
}

function validateCloseReceipt(file, rootRunId, marker = readMarker()) {
  if (!file || !rootRunId) return 'l5/l6 clear requires --task-status-receipt and --root-run-id';
  let value;
  try {
    value = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (error) {
    return `task-status receipt unavailable: ${error.message}`;
  }
  if (!value || value.schema_version !== 1 || value.artifact_type !== 'task_status_receipt') {
    return 'task-status receipt has the wrong contract';
  }
  const required = [
    'issued_at', 'repo_identity', 'goal', 'phase', 'candidate_commit',
    'candidate_tree_sha', 'acceptance_verdict', 'accepted_blockers', 'deferred_count',
    'active_owned_worktrees', 'active_owned_branches', 'integration_target',
    'product_merged', 'consumer_updated', 'pushed', 'zero_residue',
    'mission_terminal', 'campaigns_terminal', 'evidence', 'can_merge',
    'failed_predicates',
  ];
  const evidenceKeys = [
    'mission', 'campaigns', 'lifecycle', 'integration', 'merge_preflight', 'merge_execution',
    'merge_provenance',
  ];
  if (required.some((key) => !Object.prototype.hasOwnProperty.call(value, key))
      || !Array.isArray(value.accepted_blockers)
      || !Array.isArray(value.failed_predicates)
      || value.failed_predicates.length !== 0
      || value.acceptance_verdict !== 'accepted'
      || value.mission_terminal !== true
      || value.campaigns_terminal !== true
      || value.product_merged !== true
      || value.zero_residue !== true
      || !value.evidence
      || typeof value.evidence !== 'object'
      || evidenceKeys.some((key) => (
        !value.evidence[key] || value.evidence[key].status !== 'valid'
      ))
      || value.evidence.merge_execution.execution_status !== 'complete') {
    return 'task-status receipt is not a complete closeout receipt';
  }
  if (value.root_run_id !== rootRunId) return 'task-status receipt root_run_id mismatch';
  const expectedIdentity = marker && marker.repo_root
    ? markerRepoIdentity(marker.repo_root)
    : null;
  if (!expectedIdentity || value.repo_identity !== expectedIdentity) {
    return 'task-status receipt repository binding mismatch';
  }
  if (value.can_close !== true) return 'task-status receipt can_close is not true';
  if (typeof value.issued_at !== 'string'
      || !Number.isFinite(Date.parse(value.issued_at))
      || Math.abs(Date.now() - Date.parse(value.issued_at)) > 5 * 60 * 1000) {
    return 'task-status receipt is stale';
  }
  const { receipt_digest: receiptDigest, ...body } = value;
  if (!/^[a-f0-9]{64}$/u.test(receiptDigest || '')
      || canonicalDigest(body) !== receiptDigest) {
    return 'task-status receipt digest is invalid';
  }
  return null;
}

function cmdClear(args) {
  const target = writeTarget();
  if (target.refused) { process.stderr.write(refusalLine('clear', target)); return 3; }
  const record = readSessionRecord(target.id);
  const marker = record && record.level !== null ? record : null;
  const explicitCloseReceipt = args['task-status-receipt'] !== undefined
    || args['root-run-id'] !== undefined;
  if (explicitCloseReceipt || (marker && (marker.level === 'l5' || marker.level === 'l6'))) {
    const bindingMarker = marker || { repo_root: gitToplevel() };
    const reason = validateCloseReceipt(
      args['task-status-receipt'],
      args['root-run-id'],
      bindingMarker,
    );
    if (reason) {
      process.stderr.write(`session-mode: close blocked: ${reason}\n`);
      return 1;
    }
  }
  try {
    fs.unlinkSync(target.file);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      process.stderr.write(`session-mode: marker clear failed: ${error.message}\n`);
      return 1;
    }
  }
  if (fs.existsSync(target.file)) {
    process.stderr.write('session-mode: marker clear failed: marker still exists\n');
    return 1;
  }
  process.stdout.write(`${JSON.stringify({ ok: true, cleared: target.file }, null, 2)}\n`);
  return 0;
}

function retireFail(reason) {
  process.stderr.write(`session-mode: retire refused: ${reason}\n`);
  return 1;
}

function gitOk(repoRoot, args) {
  try {
    execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

function cmdRetire(args) {
  const sessionId = args.session;
  const receiptFile = args['integration-receipt'];
  const integrationRef = args['integration-ref'] || 'develop';
  const repoRoot = args['repo-root'] ? path.resolve(args['repo-root']) : gitToplevel();
  if (!sessionId || !receiptFile) {
    process.stderr.write('session-mode: retire requires --session <id> and --integration-receipt <file>\n');
    return 2;
  }
  const parentId = typeof process.env.AUTOPILOT_PARENT_SESSION_ID === 'string' ? normalizeSessionId(process.env.AUTOPILOT_PARENT_SESSION_ID.trim()) : '';
  if (parentId && normalizeSessionId(sessionId) === parentId) {
    process.stderr.write(refusalLine('retire', { source: 'explicit', reason: `--session is the parent session ${parentId}; a child never retires the parent's marker` }));
    return 3;
  }
  const target = path.join(markerDir(), `${normalizeSessionId(sessionId)}.json`);
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (error) {
    return retireFail(`marker unreadable: ${error.message}`);
  }
  if (!marker || typeof marker !== 'object' || !LEVELS.has(marker.level)
      || typeof marker.repo_root !== 'string') {
    return retireFail('marker malformed');
  }
  let markerRepo;
  let thisRepo;
  try {
    markerRepo = fs.realpathSync(marker.repo_root);
    thisRepo = fs.realpathSync(repoRoot);
  } catch (error) {
    return retireFail(`repo_root unresolved: ${error.message}`);
  }
  if (markerRepo !== thisRepo) return retireFail('marker belongs to a different repository');
  const managed = marker.level === 'l5' || marker.level === 'l6'
    || (marker.level === 'l3' && ['l4', 'l5', 'l6'].includes(marker.entry_level));
  if (!managed) return retireFail('marker is not a managed (l5/l6 or degraded-from-l4+) marker; nothing for the bridge to refuse');
  const admission = marker.mission_routing && marker.mission_routing.admission;
  const graphDigest = admission && admission.mission_graph_digest;
  if (!SHA256.test(graphDigest || '')) return retireFail('marker carries no Mission graph digest');

  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(path.resolve(receiptFile), 'utf8'));
  } catch (error) {
    return retireFail(`integration receipt unreadable: ${error.message}`);
  }
  const edge = receipt && receipt.artifact_type === 'merge_execution_receipt'
    && receipt.status === 'complete' && Array.isArray(receipt.edges) && receipt.edges[0];
  if (!edge || edge.status !== 'executed'
      || !/^[a-f0-9]{40}$/u.test(edge.source_sha || '')
      || !/^[a-f0-9]{40}$/u.test(edge.accepted_sha || '')
      || typeof edge.source_ref !== 'string' || typeof edge.unit_id !== 'string') {
    return retireFail('integration receipt is not a complete merge_execution_receipt from record-integration.js');
  }

  // Bind the receipt to the marker through the Mission registry: the graph digest
  // names a lineage, the lineage holds a claim for unit_id, and that claim's branch
  // is the receipt's source_ref.
  let commonDir;
  try {
    commonDir = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (error) {
    return retireFail(`git common dir unresolved: ${error.message}`);
  }
  let registry;
  try {
    registry = JSON.parse(fs.readFileSync(path.join(commonDir, 'autopilot', 'mission', 'registry.json'), 'utf8'));
  } catch (error) {
    return retireFail(`Mission registry unreadable: ${error.message}`);
  }
  let lineages = Object.entries((registry && registry.missions) || {})
    .filter(([, entry]) => entry && entry.mission_graph_digest === graphDigest);
  if (lineages.length === 0) return retireFail('no Mission lineage was prepared for the marker graph digest');
  // A marker records only the graph digest, not its lineage; a re-adopted plan (same
  // graph, reworded intent) yields a second lineage with the same digest. Do not pick
  // one silently: the operator names it with --lineage <adoption-key>.
  if (args.lineage) {
    lineages = lineages.filter(([key]) => key === args.lineage);
    if (lineages.length === 0) return retireFail('--lineage names no Mission lineage with the marker graph digest');
  } else if (lineages.length > 1) {
    return retireFail(`marker graph digest is shared by ${lineages.length} Mission lineages (${lineages.map(([key]) => key.slice(0, 12)).join(', ')}); pass --lineage <adoption-key> to name the integrated one`);
  }
  let bound = null;
  for (const [adoptionKey] of lineages) {
    let state;
    try {
      state = JSON.parse(fs.readFileSync(path.join(commonDir, 'autopilot', 'mission', 'states', `${adoptionKey}.json`), 'utf8'));
    } catch {
      continue;
    }
    for (const claim of Object.values((state && state.claims) || {})) {
      const branch = claim && claim.campaign_contract_draft && claim.campaign_contract_draft.branch;
      if (claim && claim.graph_node_id === edge.unit_id && typeof branch === 'string'
          && `refs/heads/${branch}` === edge.source_ref) {
        bound = { adoptionKey, claim_id: claim.claim_id, branch };
        break;
      }
    }
    if (bound) break;
  }
  if (!bound) return retireFail('integration receipt unit_id/source_ref match no claim of the marker lineage');

  // Git re-derivation: both commits exist, source ⊂ accepted ⊂ integration ref.
  if (!gitOk(repoRoot, ['cat-file', '-e', `${edge.source_sha}^{commit}`])) return retireFail('receipt source_sha does not resolve');
  if (!gitOk(repoRoot, ['cat-file', '-e', `${edge.accepted_sha}^{commit}`])) return retireFail('receipt accepted_sha does not resolve');
  if (integrationRef.startsWith('-')) return retireFail('integration ref must be a ref name, not an option');
  if (!gitOk(repoRoot, ['rev-parse', '--verify', '-q', '--end-of-options', `${integrationRef}^{commit}`])) return retireFail(`integration ref ${integrationRef} does not resolve`);
  if (!gitOk(repoRoot, ['merge-base', '--is-ancestor', edge.source_sha, edge.accepted_sha])) return retireFail('source_sha is not an ancestor of accepted_sha');
  if (!gitOk(repoRoot, ['merge-base', '--is-ancestor', '--end-of-options', edge.accepted_sha, integrationRef])) return retireFail(`accepted_sha is not an ancestor of ${integrationRef}`);

  try {
    fs.unlinkSync(target);
  } catch (error) {
    return retireFail(`marker unlink failed: ${error.message}`);
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    retired: target,
    session_id: marker.session_id,
    lineage: bound.adoptionKey,
    graph_node_id: edge.unit_id,
    claim_id: bound.claim_id,
    branch: bound.branch,
    accepted_sha: edge.accepted_sha,
    integration_ref: integrationRef,
  }, null, 2)}\n`);
  return 0;
}

// `sweep` (plan §5.A): bounded cleanup of the marker directory, callable by readers, the watcher and the
// dispatch rails (reader-side cleanups pass --grace-ms 0). Prints one line of JSON {removed, remaining} and
// exits 0. --max N: at most N removals this call (default 500 = SWEEP_MAX_REMOVALS; 0 = NO cap, an explicit
// value, not a refusal). --grace-ms M: expires_at must be more than M ms in the past (default 86400000 = 24 h;
// 0 = reader-side "past expiry is dead NOW", including expired campaign markers and unparsable expires_at —
// the 24 h TTL of LIVE markers is untouched; only the deletion grace for already-expired files shrinks). The
// caller's own marker is protected when the environment names an explicit session id.
function cmdSweep(args) {
  const max = args.max === undefined ? SWEEP_MAX_REMOVALS : Number(args.max);
  const graceMs = args['grace-ms'] === undefined ? SWEEP_EXPIRED_AFTER_MS : Number(args['grace-ms']);
  if (!Number.isInteger(max) || max < 0) {
    process.stderr.write('session-mode: sweep: --max needs an integer >= 0 (0 = no cap)\n');
    return 2;
  }
  if (!Number.isInteger(graceMs) || graceMs < 0) {
    process.stderr.write('session-mode: sweep: --grace-ms needs an integer >= 0 milliseconds\n');
    return 2;
  }
  const dir = markerDir();
  const protect = hasExplicitSessionId() ? path.join(dir, `${getSessionId()}.json`) : null;
  const { removed, remaining } = sweepExpiredMarkers(dir, protect, Date.now(), { max, graceMs });
  process.stdout.write(`${JSON.stringify({ removed, remaining })}\n`);
  return 0;
}

function cmdStatus() {
  const m = readSessionRecord();
  // A plain-session record is not an orchestrator mode: active:false, level "none" (the file keeps null).
  const out = !m
    ? { active: false, marker_path: markerPath() }
    : (m.level === null
      ? { active: false, marker_path: markerPath(), ...m, level: 'none' }
      : { active: true, marker_path: markerPath(), ...m });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return 0;
}

// Prints the active marker's job root (empty when no live marker / no root). Rails call this
// to pick the lineage root for an ad-hoc dispatch; always exit 0 so a missing marker is silent.
function cmdRoot() {
  const m = readSessionRecord();
  process.stdout.write(m && typeof m.root_run_id === 'string' ? `${m.root_run_id}\n` : '\n');
  return 0;
}

// `write-target [--rail]`: print the resolver's id for this environment (shell rails read it). Rule 3: a rail
// exports it as AUTOPILOT_PARENT_SESSION_ID to every child runner. --rail never fails: on a refusal it prints the
// inherited P (fail closed: the descendants stay unable to write under it); with nothing it prints an empty line.
function cmdWriteTarget(args) {
  const t = resolveMarkerWriteTarget({ explicitId: typeof args.explicit === 'string' ? args.explicit : undefined });
  if (t.refused) {
    if (args.rail) {
      process.stdout.write(`${normalizeSessionId((process.env.AUTOPILOT_PARENT_SESSION_ID || '').trim())}\n`);
      return 0;
    }
    process.stderr.write(refusalLine('write-target', t));
    return 3;
  }
  process.stdout.write(`${t.id}\n`);
  return 0;
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (cmd) {
    case 'set': return cmdSet(args);
    case 'clear': return cmdClear(args);
    case 'retire': return cmdRetire(args);
    case 'bind-campaign-root': return cmdBindCampaignRoot(args);
    case 'ensure-child': return cmdEnsureChild();
    case 'sweep': return cmdSweep(args);
    case 'status': return cmdStatus();
    case 'root': return cmdRoot();
    case 'write-target': return cmdWriteTarget(args);
    default:
      process.stderr.write(
        'Usage: session-mode.js set [--level none] [--root-run-id <id>] (plain session) | ' +
        'set --level l3|l4|l5|l6 [--entry-level l3|l4|l5|l6] ' +
        '[--fallback none|solo|precondition_failed] [--repo-root <dir>] [--ttl-hours N] [--root-run-id <id>] | ' +
        'set --size XS|S|M|L|XL [--urgent] [--bug] [--base-ref <sha>] [--fleet-task <id>] [--refresh] (create-or-merge; size only moves up) | ' +
        'set --new-task [--size XS|S|M|L|XL] [--urgent] [--bug] [--base-ref <sha>] [--fleet-task <id>] [--refresh] (restart the stage walk for a second task) | ' +
        'clear | retire --session <id> --integration-receipt <file> [--integration-ref <ref>] | bind-campaign-root --root <id> (--repo-identity <id> | --repo-root <dir>) | ensure-child (SessionStart payload on stdin) | ' +
        'sweep [--max N] [--grace-ms M] (bounded marker-dir cleanup; prints {removed, remaining}; --max 0 = no cap; --grace-ms 0 = expired-now is dead) | write-target [--rail] | status | root\n',
      );
      return 2;
  }
}

if (require.main === module) process.exit(main());
module.exports = {
  DEV_FLOW_ADMISSION_REJECTION_CODE,
  devFlowAdmissionRejection,
  readMarker,
  readSessionRecord,
  isAutonomousSession,
  readSessionRoot,
  ensurePlainMarker,
  endSession,
  refreshClampedMarkerOnUserPromptSubmit,
  sweepExpiredMarkers,
  unlinkIfStillExpired,
  resolveJobRoot,
  getSessionId,
  resolveMarkerWriteTarget,
  normalizeSessionId,
  markerPath,
  markerRepoIdentity,
  validateManagedDevFlowAdmission,
  campaignCarriesMissionProjection,
  campaignRootRunId,
  bindCampaignRoot,
  hasExplicitSessionId,
  validateCloseReceipt,
  verifyMissionRoutingProjection,
  LEVELS,
  SIZES,
  NEW_TASK_CLEARED,
  markerDir,
  writeMarkerFile,
  defaultBaseRef,
  PHASE_LOCK_TIMEOUT_MS,
  SWEEP_MAX_REMOVALS,
  SWEEP_EXPIRED_AFTER_MS,
  RESUME_GRACE_MS,
  derivePlanReceiptFromGit,
  isReceiptBlobValid,
};
