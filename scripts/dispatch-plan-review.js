#!/usr/bin/env node
'use strict';

/**
 * Durable heterogeneous plan-review session controller.
 * Stage event: `[stage:plan/review-genN] <verdict> receipt=<sha>` per generation, and
 * `[stage:plan/frozen] <path>@<sha>` when the plan is first sealed (scripts/lib/stage-event.js).
 *
 * Identity: canonical git repository + caller-stable logical_plan_id. A ticket,
 * runner, model, process, cwd, or session change cannot open another budget.
 * Width: 1-4 frozen seats in one generation. Each seat gets at most two
 * transport/parser attempts. Generation 2 is the hard semantic terminal cap.
 *
 * Non-obvious contracts (each has burned a real dispatch round):
 *  - --plan-file resolves against --repo-root, not the cwd (a relative path once read a stale
 *    plan from the wrong checkout). Artifacts carry plan_git_blob_sha / repo_head_sha /
 *    plan_dirty_vs_head; --expect-revision <rev> refuses a plan that differs from <rev>:<path>.
 *  - Rubric IDs must match `- R1: [label] ...` (id directly followed by `:` or
 *    punctuation, no intervening space/paren) or the rubric parses as having
 *    "no stable IDs" and the whole review round is worthless.
 *  - A disposition file's `generation` field is THE GENERATION IT ADJUDICATED,
 *    not the generation about to be dispatched. A generation-2 dispatch that
 *    consumes a disposition file from round 1 must write generation: 1 in that
 *    file, or the loader rejects it as "disposition file identity or shape is
 *    invalid".
 *  - Swapping the panel mid-run (editing the manifest) requires clearing this
 *    logical plan's sealed state first (find it: `grep -rl
 *    --include=state.json <logical_plan_id> ~/.autopilot/plan-review/`) or
 *    every subsequent call fails with "frozen rubric/manifest seal mismatch".
 *    (That recipe deliberately avoids a `*` glob before `/state.json`: the
 *    literal two-character sequence would close this block comment and make
 *    the whole file unparseable — it did, from 74bd15bc to the fix.)
 *    Clearing state before any
 *    seat has actually consumed review content is a legitimate reset — record
 *    it in the plan's Review log for audit.
 *  - Default `--timeout` (5m) starves a `max`/`xhigh`-effort seat before it can
 *    respond — pass `--timeout 20m` explicitly for any non-default effort. A
 *    timed-out seat with an empty stdout capture gets misclassified as a
 *    binding mismatch (empty raw -> null reference) rather than a timeout;
 *    check the scratch dir's stderr for a bare prompt echo before trusting
 *    that classification.
 *  - A `plan_growth_hard_stop` (plan grew past the growth-stop ratio versus the frozen baseline)
 *    dispatches ZERO seats. Depth-0 confirms the growth by re-invoking the SAME session with
 *    `--confirm-growth "<reason>"`: the round then proceeds as an ordinary review and the
 *    generation artifact records the reason under `growth_confirmation`. Without the flag the
 *    refusal artifact carries `terminal: false` and writes NO terminal lock — the round consumed
 *    zero seats, so the session stays resumable and the printed resume command (the same
 *    invocation plus `--confirm-growth`) re-runs the very same round. Never raise the ratios to
 *    make a stop disappear. A session that reached a REAL semantic verdict stays terminal and
 *    cannot be reopened with this flag.
 */

const crypto = require('crypto');
const fs = require('fs');
const { createEmitter } = require('./lib/agent-event-emit');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  createRunnerTransportEnvelope,
} = require('../src/transport/runner-envelope');
const {
  normalizePlanReviewPayload,
  redactLocators,
} = require('./lib/plan-review-normalize');
const {
  applyDispositions,
  backlogCandidates,
  bindSectionAnchors,
  demoteNoReachableScenario,
  loadDispositionFile,
  normalizeAndDedupeFindings,
  unresolvedCandidateFingerprints,
} = require('./lib/plan-review-findings');
const repairRecheck = require('./lib/repair-recheck');
const planConvergence = require('./lib/plan-convergence');
const loopConvergence = require('./lib/loop-convergence');
const { effortSeatTimeoutSeconds } = require('./lib/plan-review-timeout');
const { createPanelManifest } = require('./lib/plan-review-panel');
const { stageWrite } = require('./lib/stage-write');
const familyGate = require('./lib/review-family-gate');
const cnGate = require('./lib/cn-model-dispatch-gate');
const { loadContextFiles, renderContextBlock } = require('./lib/plan-review-context');
const LAYOUT = require('./lib/repo-layout.js'); // work-record locations (plans dir, projects index) come from the registry

const SCRIPT_DIR = __dirname;
const DISPATCH_AUTHOR = path.join(SCRIPT_DIR, 'dispatch-author.sh');
const RUBRIC_FREEZE = path.join(SCRIPT_DIR, 'rubric-freeze.js');
const DEFAULT_STATE_ROOT = path.join(os.homedir(), '.autopilot', 'plan-review');
const DEFAULTS = Object.freeze({
  maxGenerations: 2,
  maxWallSeconds: 7200,
  growthWarnRatio: 1.25,
  growthStopRatio: 1.5,
  effort: 'xhigh',
  timeout: '5m',
});
const RUNNERS = new Set([
  'codex',
  'agy',
  'grok',
  'cc-shim',
  'anthropic-compatible',
  'claude-native',
  'kimi',
  'cursor',
  'opencode',
]);
const EFFORTS = new Set(['default', 'low', 'medium', 'high', 'xhigh', 'max']);

class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

function usage() {
  return `Usage:
  node scripts/dispatch-plan-review.js \\
    --repo-root <repo> --plan-file <plan> --rubric-file <rubric> \\
    --ticket <id> --session-id <id> --generation <1|2> \\
    --manifest-file <manifest.json> [--disposition-file <decisions.json>] \\
    [--context-file <repo-source-file>]... [--timeout <Ns|Nm>] [--state-dir <dir>] [--now <ISO-8601>] \\
    [--allow-unregistered] [--no-topology-fallbacks] [--expect-revision <git-rev>] \\
    [--panel-change "<reason>"] [--confirm-growth "<reason>"] \\
    [--same-family-exception "<d-xxxxxxxx|fleet message id>: <reason>"]
  node scripts/dispatch-plan-review.js --repair-recheck <g2-artifact.json> --plan-file <repaired plan> \\
    --manifest-file <manifest.json> --implementer-family <family[,family]> [--dispositions <g2-dispositions.json>] [--timeout <Ns|Nm>] [--out <file>]

--plan-file: a relative path resolves against --repo-root (never the cwd) and must stay inside
  it (an absolute path may point elsewhere but then carries no git provenance); a warning is printed if the cwd has a same-named file with different content. Artifacts
  record plan_path, plan_git_blob_sha, repo_head_sha, plan_dirty_vs_head next to plan_sha256.

--timeout <Ns|Nm>: per-seat timeout; default is the effort tier scaled by payload size.

--expect-revision: refuse to start (exit 2, 0 seats dispatched) unless the plan file's git blob
  sha equals that of <git-rev>:<plan path>; the message names both shas.

--confirm-growth "<reason>": depth-0 confirmation of a plan_growth_hard_stop refusal (plan grew
  past the growth-stop ratio versus the frozen baseline). With the flag the round passes the
  growth check and dispatches as an ordinary review; the reason and the growth ratio are recorded
  in the generation artifact (growth_confirmation). Without it the refusal stands but is NOT
  terminal: 0 seats are dispatched, no terminal lock is written, the session stays resumable, and
  the message prints a copy-pasteable resume command carrying --confirm-growth. A session that
  already reached a real semantic verdict stays terminal; the flag cannot reopen it. Never raise
  the growth ratios to avoid the stop.

Cross-family rule: READY needs at least one reviewed seat whose model family is not Claude's (the depth-0
  family). Claude-only reviewed seats downgrade the verdict to CONDITIONAL (policy_reason
  no_cross_family_seat, terminal) and check-phase-review-receipt.js Mode B fails. --same-family-exception
  "<source>: <reason>" (source = decision card id or fleet message id; no source is refused) lifts it and is
  recorded in the artifact. No environment variable lifts it.

--allow-unregistered: skip the plan_unregistered refusal (the plan must have a
  docs/projects/INDEX.md row with Version "active") — for a scratch/consumer repo. Auto-
  allowed with no flag needed when the repo has no docs/projects/INDEX.md at all.

--no-topology-fallbacks: do not fill a seat's empty fallbacks from the topology
  (AUTOPILOT_TOPOLOGY_FILE or ~/.autopilot/topology.json). By default, generation 1 adds up to two
  qualified, ready, different-family candidates to every seat whose fallbacks are empty, BEFORE the
  manifest is sealed; later generations use the sealed copy. A required seat that still has no
  fallback prints "required seat has no fallback" on stderr.

--context-file: optional, repeatable. Hands seats read-only repo source files so claims about
  code can be checked (default for non-codex seats: plan + rubric text only; codex seats can already read the repo tree). Files must live inside
  --repo-root, use an allowlisted source extension, and stay within 12 files / 64 KB each /
  256 KB total. Evidence, review-output, disposition and plan/rubric paths are refused (blind
  dispatch). The PATH SET is sealed with the session: generation 2 must pass the identical
  set or it is refused (exit 3). A changed file CONTENT is resealed as a new version (state
  context_versions, one stderr line naming the files); every generation artifact carries the
  context_sha256 it was reviewed against.

--repair-recheck: after a plan stopped at generation 2 with candidate blockers (policy_reason
  generation_cap_requires_depth_0_adjudication) is repaired, ONE seat from the manifest whose family is not
  the implementer's answers fixed | not_fixed per blocker (no new findings possible; extra keys are rejected).
  Writes <plan stem>.g2-recheck.json; the generation-2 artifact stays immutable. All fixed -> READY /
  generation_cap_repair_recheck_passed. Any not_fixed -> CONDITIONAL / generation_cap_requires_depth_0_adjudication
  listing only those blockers. Invalid answer, no cross-family seat or transport failure: CONDITIONAL, exit 5,
  nothing frozen. --dispositions supplies generation-2 decisions for every candidate blocker;
  only accepted blockers are rechecked.

Legacy compatibility:
  replace --manifest-file with --runner/--model/--effort/--endpoint and optional
  --deep-* flags. --logical-plan-id is recommended; omitted legacy calls use a
  frozen ticket-bound compatibility identity.

Hard limits: 1-4 seats, two attempts per seat, plan-loop generations bounded by generationCapFor(policy, 'plan') (policy 1 keeps 2), 7200s.
--allow-same-family: warn instead of refusing when two manifest seats share a model family.`;
}

function parseArgs(argv) {
  const opts = {
    effort: DEFAULTS.effort,
    timeout: DEFAULTS.timeout,
    maxGenerations: DEFAULTS.maxGenerations,
    maxWallSeconds: DEFAULTS.maxWallSeconds,
    growthWarnRatio: DEFAULTS.growthWarnRatio,
    growthStopRatio: DEFAULTS.growthStopRatio,
    stateDir: process.env.AUTOPILOT_PLAN_REVIEW_STATE_DIR || DEFAULT_STATE_ROOT,
  };
  const flags = new Map([
    ['--repo-root', 'repoRoot'],
    ['--plan-file', 'planFile'],
    ['--expect-revision', 'expectRevision'],
    ['--rubric-file', 'rubricFile'],
    ['--manifest-file', 'manifestFile'],
    ['--disposition-file', 'dispositionFile'],
    ['--logical-plan-id', 'logicalPlanId'],
    ['--ticket', 'ticket'],
    ['--session-id', 'sessionId'],
    ['--generation', 'generation'],
    ['--runner', 'runner'],
    ['--model', 'model'],
    ['--effort', 'effort'],
    ['--timeout', 'timeout'],
    ['--endpoint', 'endpoint'],
    ['--deep-runner', 'deepRunner'],
    ['--deep-model', 'deepModel'],
    ['--deep-effort', 'deepEffort'],
    ['--deep-endpoint', 'deepEndpoint'],
    ['--state-dir', 'stateDir'],
    ['--max-generations', 'maxGenerations'],
    ['--policy-version', 'policyVersion'],
    ['--prior-checks-file', 'priorChecksFile'],
    ['--max-wall-seconds', 'maxWallSeconds'],
    ['--growth-warn-ratio', 'growthWarnRatio'],
    ['--growth-stop-ratio', 'growthStopRatio'],
    ['--now', 'now'],
    ['--same-family-exception', 'sameFamilyExceptionRaw'],
    ['--panel-change', 'panelChangeReason'],
    ['--confirm-growth', 'confirmGrowthRaw'],
    ['--fleet-task', 'fleetTask'],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    }
    if (arg === '--context-file') {
      if (index + 1 >= argv.length || argv[index + 1] === '') {
        throw new CliError('--context-file requires a non-empty value');
      }
      (opts.contextFiles = opts.contextFiles || []).push(argv[++index]);
      continue;
    }
    if (arg === '--allow-unregistered') {
      opts.allowUnregistered = true;
      continue;
    }
    if (arg === '--no-topology-fallbacks') {
      opts.noTopologyFallbacks = true;
      continue;
    }
    if (arg === '--allow-same-family') {
      opts.allowSameFamily = true;
      continue;
    }
    const key = flags.get(arg);
    if (!key) throw new CliError(`unknown argument: ${arg}`);
    if (index + 1 >= argv.length || argv[index + 1] === '') {
      throw new CliError(`${arg} requires a non-empty value`);
    }
    opts[key] = argv[++index];
    if (key === 'timeout') opts.timeoutExplicit = true;
  }
  for (const key of ['repoRoot', 'planFile', 'rubricFile', 'ticket', 'sessionId', 'generation']) {
    if (!opts[key]) throw new CliError(`missing required option: ${key}`);
  }
  opts.generation = positiveInteger(opts.generation, '--generation');
  // A new session starts on policy version 2 (plan loop cap from generationCapFor(2, 'plan'); open-blocker stop rule). An omitted
  // --policy-version inherits the frozen version when the session already exists (see the resume check below);
  // an explicit 1 is accepted only to resume a frozen version-1 session, never to freeze a new one.
  opts.policyVersionExplicit = opts.policyVersion !== undefined;
  opts.maxGenerationsExplicit = argv.includes('--max-generations');
  opts.policyVersion = opts.policyVersion === undefined ? 2 : positiveInteger(opts.policyVersion, '--policy-version');
  if (opts.policyVersion !== 1 && opts.policyVersion !== 2) throw new CliError('--policy-version must be 1 or 2');
  const hardCap = repairRecheck.generationCapFor(opts.policyVersion, 'plan');
  if (opts.policyVersion === 2 && !opts.maxGenerationsExplicit) opts.maxGenerations = hardCap;
  opts.maxGenerations = positiveInteger(opts.maxGenerations, '--max-generations');
  opts.maxWallSeconds = positiveInteger(opts.maxWallSeconds, '--max-wall-seconds');
  opts.growthWarnRatio = positiveNumber(opts.growthWarnRatio, '--growth-warn-ratio');
  opts.growthStopRatio = positiveNumber(opts.growthStopRatio, '--growth-stop-ratio');
  if (opts.generation > hardCap) throw new CliError(`generation exceeds hard cap ${hardCap}`, 3);
  if (opts.maxGenerations > hardCap) throw new CliError(`max-generations cannot exceed hard cap ${hardCap}`);
  if (opts.maxWallSeconds > 7200) throw new CliError('max-wall-seconds cannot exceed hard cap 7200');
  if (opts.growthWarnRatio > 1.25 || opts.growthStopRatio > 1.5
      || opts.growthWarnRatio >= opts.growthStopRatio) {
    throw new CliError('plan growth ratios exceed or contradict hard ceilings');
  }
  if (opts.sameFamilyExceptionRaw !== undefined) {
    const parsed = familyGate.parseException(opts.sameFamilyExceptionRaw);
    if (parsed.error) throw new CliError(`--same-family-exception ${parsed.error}`);
    opts.sameFamilyException = { source: parsed.source, reason: parsed.reason };
  }
  if (opts.panelChangeReason !== undefined) {
    if (opts.panelChangeReason.trim() === '') {
      throw new CliError('--panel-change requires a non-empty reason');
    }
    opts.panelChangeReason = opts.panelChangeReason.trim();
  }
  if (opts.confirmGrowthRaw !== undefined) {
    // Depth-0 confirmation of a plan_growth_hard_stop refusal: the reason is recorded verbatim
    // (trimmed) in the generation artifact as growth_confirmation.
    if (opts.confirmGrowthRaw.trim() === '') {
      throw new CliError('--confirm-growth requires a non-empty reason');
    }
    opts.confirmGrowth = opts.confirmGrowthRaw.trim();
  }
  opts.timeoutSeconds = parseTimeoutSeconds(opts.timeout);
  if (opts.timeoutSeconds > opts.maxWallSeconds) {
    throw new CliError('--timeout cannot exceed the wall-clock budget');
  }
  if (!/^[A-Za-z0-9._-]+$/.test(opts.ticket)) {
    throw new CliError('--ticket must match [A-Za-z0-9._-]+');
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(opts.sessionId)) {
    throw new CliError('--session-id must match [A-Za-z0-9._:-]+');
  }
  if (opts.logicalPlanId && !/^[A-Za-z0-9._:-]+$/.test(opts.logicalPlanId)) {
    throw new CliError('--logical-plan-id must match [A-Za-z0-9._:-]+');
  }
  if (opts.now !== undefined
      && (!Number.isFinite(Date.parse(opts.now))
        || process.env.AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS !== '1')) {
    throw new CliError('--now is valid only under the explicit test seam');
  }
  const hasManifest = Boolean(opts.manifestFile);
  const hasLegacy = Boolean(opts.runner || opts.model || opts.deepRunner || opts.deepModel);
  if (hasManifest && hasLegacy) {
    throw new CliError('--manifest-file cannot be combined with legacy reviewer flags');
  }
  if (!hasManifest && (!opts.runner || !opts.model)) {
    throw new CliError('provide --manifest-file or the legacy --runner and --model tuple');
  }
  opts.repoRoot = canonicalDirectory(opts.repoRoot, '--repo-root');
  opts.planFile = resolvePlanFile(opts.planFile, opts.repoRoot, '--plan-file');
  opts.rubricFile = resolvePlanFile(opts.rubricFile, opts.repoRoot, '--rubric-file');
  if (opts.manifestFile) opts.manifestFile = canonicalFile(opts.manifestFile, '--manifest-file');
  if (opts.dispositionFile) {
    opts.dispositionFile = canonicalFile(opts.dispositionFile, '--disposition-file');
  }
  opts.stateDir = path.resolve(opts.stateDir);
  return opts;
}

function positiveInteger(value, label) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new CliError(`${label} must be a positive integer`);
  }
  return parsed;
}

function positiveNumber(value, label) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new CliError(`${label} must be positive`);
  }
  return parsed;
}

function parseTimeoutSeconds(value) {
  const match = /^([1-9][0-9]*)(s|m)$/.exec(String(value || '').trim().toLowerCase());
  if (!match) throw new CliError('--timeout must use positive Ns or Nm syntax');
  const seconds = Number(match[1]) * (match[2] === 'm' ? 60 : 1);
  if (!Number.isSafeInteger(seconds)) throw new CliError('--timeout is outside the supported range');
  return seconds;
}

function canonicalDirectory(raw, label) {
  let resolved;
  try {
    resolved = fs.realpathSync(raw);
  } catch (error) {
    throw new CliError(`${label} is not readable: ${raw}`);
  }
  if (!fs.statSync(resolved).isDirectory()) throw new CliError(`${label} must be a directory`);
  return resolved;
}

function canonicalFile(raw, label) {
  let resolved;
  try {
    resolved = fs.realpathSync(raw);
  } catch (error) {
    throw new CliError(`${label} is not readable: ${raw}`);
  }
  if (!fs.statSync(resolved).isFile()) throw new CliError(`${label} must be a regular file`);
  return resolved;
}

// --plan-file and --rubric-file resolve against --repo-root (like --context-file), never the cwd:
// a relative path read from the wrong checkout silently reviewed a stale file (2026-11-04). The
// resolved file must live inside --repo-root. If cwd holds a same-named file with different bytes,
// warn.
function resolvePlanFile(raw, repoRoot, label = '--plan-file') {
  const wasRelative = !path.isAbsolute(raw);
  const resolved = canonicalFile(wasRelative ? path.join(repoRoot, raw) : raw, label);
  const rel = path.relative(repoRoot, resolved);
  // Only a RELATIVE path is held to containment (it cannot name the other checkout by accident);
  // an explicit absolute path outside --repo-root stays allowed, but carries no git provenance.
  if (wasRelative && (rel === '' || rel.startsWith('..') || path.isAbsolute(rel))) {
    throw new CliError(`${label} must be inside --repo-root: ${resolved}`);
  }
  if (wasRelative) {
    try {
      const other = fs.realpathSync(path.resolve(raw));
      if (other !== resolved && fs.statSync(other).isFile()
          && !fs.readFileSync(other).equals(fs.readFileSync(resolved))) {
        process.stderr.write(`dispatch-plan-review: warning: ${raw} also exists under the cwd with different content; reviewing the --repo-root copy ${resolved}\n`);
      }
    } catch (error) { /* no cwd twin */ }
  }
  return resolved;
}

function gitOut(repoRoot, args) {
  const run = spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return run.status === 0 ? run.stdout.trim() : null;
}

// Object-id algorithm of the repo, independent of any path or revision. `rev-parse
// --show-object-format` needs git >= 2.38; when the option is unsupported, fall back to the
// extensions.objectformat config, default sha1 (the only format older gits can create).
function repoObjectFormat(repoRoot) {
  const fmt = gitOut(repoRoot, ['rev-parse', '--show-object-format']);
  if (fmt === 'sha1' || fmt === 'sha256') return fmt;
  return gitOut(repoRoot, ['config', '--get', 'extensions.objectformat']) === 'sha256' ? 'sha256' : 'sha1';
}

// Provenance of the reviewed plan: blob sha of the reviewed bytes, repo HEAD, and whether the
// file differs from HEAD. Null fields when the repo is not git or the file is untracked.
function planProvenance(opts, planBytes) {
  const rel = path.relative(opts.repoRoot, opts.planFile).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { plan_path: null, plan_git_blob_sha: null, repo_head_sha: null, plan_dirty_vs_head: null };
  }
  // The blob sha is computed from the SAME Buffer that is later sealed and sent to the seats
  // (git object id = hash("blob <len>\0" + bytes)); a second read of the file could differ.
  const head = gitOut(opts.repoRoot, ['rev-parse', 'HEAD']);
  const headBlob = head ? gitOut(opts.repoRoot, ['rev-parse', `HEAD:${rel}`]) : null;
  const algo = repoObjectFormat(opts.repoRoot);
  const blob = crypto.createHash(algo)
    .update(Buffer.concat([Buffer.from(`blob ${planBytes.length}\0`), planBytes])).digest('hex');
  return {
    plan_path: rel,
    plan_git_blob_sha: blob,
    repo_head_sha: head,
    plan_dirty_vs_head: headBlob === null ? null : headBlob !== blob,
  };
}

// --expect-revision <rev>: refuse (0 seats dispatched) unless the plan bytes equal <rev>:<path>.
function checkExpectedRevision(opts, provenance) {
  if (!opts.expectRevision) return;
  if (!provenance.plan_path) {
    throw new CliError('--expect-revision needs a --plan-file inside --repo-root');
  }
  const want = gitOut(opts.repoRoot, ['rev-parse', '--verify', `${opts.expectRevision}:${provenance.plan_path}`]);
  if (!want) {
    throw new CliError(`--expect-revision ${opts.expectRevision}: ${provenance.plan_path} not found in that revision`);
  }
  if (want !== provenance.plan_git_blob_sha) {
    throw new CliError(`--expect-revision ${opts.expectRevision}: plan blob sha mismatch for ${provenance.plan_path}: `
      + `file is ${provenance.plan_git_blob_sha}, ${opts.expectRevision} has ${want}; refusing to review (0 seats dispatched)`);
  }
}

function canonicalRepoIdentity(repoRoot) {
  const run = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--git-common-dir'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (run.status !== 0) throw new CliError('--repo-root must be a git repository');
  const raw = run.stdout.trim();
  const common = path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
  return `git-common-dir:${fs.realpathSync(common)}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const key of Object.keys(value).sort()) output[key] = canonical(value[key]);
  return output;
}

function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const persisted = redactLocators(value, { skipKeys: ['repo_identity'] });
  const temp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(temp, `${JSON.stringify(persisted, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, filePath);
}

function readProcessStart(pid) {
  if (fs.existsSync('/proc/self/stat')) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const suffix = raw.slice(raw.lastIndexOf(') ') + 2).trim().split(/\s+/);
      if (suffix.length < 20 || !/^[0-9]+$/.test(suffix[19])) {
        return { status: 'unknown' };
      }
      return { status: 'live', process_start: suffix[19] };
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return { status: 'dead' };
      return { status: 'unknown' };
    }
  }
  const observed = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (observed.status !== 0 || !String(observed.stdout || '').trim()) {
    try {
      process.kill(pid, 0);
      return { status: 'unknown' };
    } catch (error) {
      return error.code === 'ESRCH' ? { status: 'dead' } : { status: 'unknown' };
    }
  }
  return {
    status: 'live',
    process_start: sha256(`ps-lstart:${String(observed.stdout).trim()}`),
  };
}

function directoryInode(directory) {
  return String(fs.lstatSync(directory).ino);
}

function exactOwner(value, inodeKey) {
  const allowed = new Set(['pid', 'process_start', 'nonce', inodeKey]);
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.keys(value).length === allowed.size
    && Object.keys(value).every((key) => allowed.has(key))
    && Number.isSafeInteger(value.pid)
    && value.pid > 0
    && typeof value.process_start === 'string'
    && /^(?:[0-9]+|[0-9a-f]{64})$/.test(value.process_start)
    && typeof value.nonce === 'string'
    && /^[0-9a-f]{32}$/.test(value.nonce)
    && typeof value[inodeKey] === 'string'
    && /^[0-9]+$/.test(value[inodeKey]);
}

function ownerLiveness(owner, expectedInode, inodeKey) {
  if (!exactOwner(owner, inodeKey) || owner[inodeKey] !== String(expectedInode)) {
    return 'unknown';
  }
  const observed = readProcessStart(owner.pid);
  if (observed.status === 'unknown') return 'unknown';
  if (observed.status === 'dead') return 'dead';
  return observed.process_start === owner.process_start ? 'live' : 'dead';
}

function currentOwner(inode, inodeKey, nonce = crypto.randomBytes(16).toString('hex')) {
  const observed = readProcessStart(process.pid);
  if (observed.status !== 'live') {
    throw new CliError('cannot establish durable process identity', 3);
  }
  return {
    pid: process.pid,
    process_start: observed.process_start,
    nonce,
    [inodeKey]: String(inode),
  };
}

function readLockOwner(lock) {
  try {
    return JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
  } catch (error) {
    throw new CliError('plan-review durable lock owner is unverifiable', 3);
  }
}

function publishLock(lock) {
  const candidate = `${lock}.acquire-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  fs.mkdirSync(candidate, { mode: 0o700 });
  const inode = directoryInode(candidate);
  const owner = currentOwner(inode, 'lock_inode');
  atomicWriteJson(path.join(candidate, 'owner.json'), owner);
  try {
    fs.renameSync(candidate, lock);
  } catch (error) {
    fs.rmSync(candidate, { recursive: true, force: true });
    throw error;
  }
  return { lock, inode, owner };
}

function acquireLock(directory, name) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = path.join(directory, name);
  try {
    return publishLock(lock);
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    let inode;
    try {
      inode = directoryInode(lock);
    } catch (statError) {
      throw new CliError('plan-review durable lock changed during inspection', 3);
    }
    const existing = readLockOwner(lock);
    const liveness = ownerLiveness(existing, inode, 'lock_inode');
    if (liveness === 'live') throw new CliError('plan-review durable identity is busy', 3);
    if (liveness !== 'dead') {
      throw new CliError('plan-review durable lock owner is unverifiable', 3);
    }
    const quarantine = `${lock}.recovering`;
    try {
      fs.renameSync(lock, quarantine);
    } catch (renameError) {
      throw new CliError('plan-review durable lock changed during recovery', 3);
    }
    if (directoryInode(quarantine) !== inode
        || ownerLiveness(readLockOwner(quarantine), inode, 'lock_inode') !== 'dead') {
      if (!fs.existsSync(lock)) fs.renameSync(quarantine, lock);
      throw new CliError('plan-review durable lock failed stale-owner proof', 3);
    }
    let replacement;
    try {
      replacement = publishLock(lock);
    } catch (retryError) {
      if (['EEXIST', 'ENOTEMPTY'].includes(retryError.code)) {
        throw new CliError('plan-review durable identity is busy', 3);
      }
      throw retryError;
    }
    fs.rmSync(quarantine, { recursive: true, force: true });
    return replacement;
  }
}

function releaseLock(handle) {
  let observed;
  try {
    observed = readLockOwner(handle.lock);
  } catch (error) {
    throw new CliError('plan-review durable lock ownership changed before release', 3);
  }
  if (directoryInode(handle.lock) !== handle.inode
      || !exactOwner(observed, 'lock_inode')
      || observed.nonce !== handle.owner.nonce
      || observed.pid !== handle.owner.pid
      || observed.process_start !== handle.owner.process_start
      || observed.lock_inode !== handle.owner.lock_inode) {
    throw new CliError('plan-review durable lock ownership changed before release', 3);
  }
  const released = `${handle.lock}.released-${handle.owner.nonce}`;
  fs.renameSync(handle.lock, released);
  fs.rmSync(released, { recursive: true, force: true });
}

const EMPTY_KEY_SET = new Set();
const SEAT_OPTIONAL_KEYS = new Set(['transport_fallback']);

// A seat's `transport_fallback` fires ONLY when the pipe failed, never when the engine answered.
// These are exactly the non-success outcomes of the runner transport envelope
// (src/transport/runner-envelope.js OUTCOMES): the runner produced no review at all.
//
// Deliberately EXCLUDED, and this is the KR5 boundary:
//   - `success` — there was an answer; a parse or semantic disagreement about it is not a
//     transport problem and must never be retried on a different pipe.
//   - `identity_mismatch` / `raw_binding_mismatch` — normalizer-produced INTEGRITY failures.
//     Something answered as the wrong identity, or the bytes did not bind. Retrying elsewhere
//     would paper over exactly the condition those statuses exist to surface.
const TRANSPORT_CLASS_FAILURES = new Set([
  'exit_failure', 'timeout', 'quota', 'unavailable', 'interrupted',
]);

function exactKeys(value, allowed, label, optional = EMPTY_KEY_SET) {
  // `optional` exists so a field can be ADDED to a frozen shape without invalidating every
  // manifest written before it: an absent optional key is not a shape error, and (see
  // normalizeTuple) an absent key is never materialized as null either, so the canonical
  // digest of a manifest that does not use the field is unchanged.
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliError(`${label} has an invalid shape`);
  }
  const keys = Object.keys(value);
  if (keys.some((key) => !allowed.has(key) && !optional.has(key))) {
    throw new CliError(`${label} has an invalid shape`);
  }
  for (const required of allowed) {
    if (!Object.prototype.hasOwnProperty.call(value, required)) {
      throw new CliError(`${label} has an invalid shape`);
    }
  }
}

function boundedString(value, label, maxLength, pattern = null) {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLength
      || (pattern && !pattern.test(value))) {
    throw new CliError(`${label} must be a 1-${maxLength} character string`);
  }
  return value;
}

// A TRANSPORT fallback is not a seat and not a tuple. It carries only the coordinates needed to
// reach the SAME logical reviewer over a different pipe: runner, model id, endpoint. It has no
// `id`, no `family`, no `role` and no `effort` on purpose —
//   - no id/role, because the seat's identity does not change: receipts still name the seat;
//   - no family, because `minimum_distinct_families` must be immune to transport events. A pipe
//     swap that could move the decorrelation math would be a semantic substitution wearing a
//     transport costume, which is the thing this feature exists to avoid;
//   - no effort, because it inherits the seat's — a different effort is a different review.
// `qualification_status` IS carried: the pair (runner, model) must be separately qualified for the
// seat's role, and the freeze has to record what was true when the manifest was frozen.
function normalizeTransportFallback(value, label) {
  exactKeys(value, new Set(['runner', 'model', 'endpoint', 'qualification_status']), label);
  boundedString(value.runner, `${label}.runner`, 64);
  boundedString(value.model, `${label}.model`, 256);
  boundedString(value.endpoint, `${label}.endpoint`, 128);
  if (!RUNNERS.has(value.runner)
      || !['qualified', 'unqualified'].includes(value.qualification_status)) {
    throw new CliError(`${label} has an invalid transport fallback`);
  }
  return {
    runner: value.runner,
    model: value.model,
    endpoint: value.endpoint,
    qualification_status: value.qualification_status,
  };
}

function normalizeTuple(value, label, includeSeatFields) {
  const keys = new Set([
    'id', 'runner', 'model', 'effort', 'endpoint', 'role', 'family',
    'readiness_status', 'qualification_status',
  ]);
  if (includeSeatFields) {
    keys.add('required');
    keys.add('excluded_families');
    keys.add('fallbacks');
  }
  // `transport_fallback` is optional so manifests frozen before it existed stay valid, and so a
  // manifest that does not use it keeps its exact canonical bytes (the key is never materialized
  // below when absent).
  exactKeys(value, keys, label, includeSeatFields ? SEAT_OPTIONAL_KEYS : EMPTY_KEY_SET);
  boundedString(value.id, `${label}.id`, 64, /^[A-Za-z][A-Za-z0-9_-]*$/);
  boundedString(value.runner, `${label}.runner`, 64);
  boundedString(value.model, `${label}.model`, 256);
  boundedString(value.endpoint, `${label}.endpoint`, 128);
  boundedString(value.role, `${label}.role`, 128);
  boundedString(value.family, `${label}.family`, 128);
  if (!RUNNERS.has(value.runner)
      || !EFFORTS.has(value.effort)
      || !['ready', 'unavailable'].includes(value.readiness_status)
      || !['qualified', 'unqualified'].includes(value.qualification_status)) {
    throw new CliError(`${label} has an invalid exact tuple`);
  }
  const tuple = {
    id: value.id,
    runner: value.runner,
    model: value.model,
    effort: value.effort,
    endpoint: value.endpoint,
    role: value.role,
    family: value.family,
    readiness_status: value.readiness_status,
    qualification_status: value.qualification_status,
  };
  if (!includeSeatFields) return tuple;
  if (typeof value.required !== 'boolean'
      || !Array.isArray(value.excluded_families)
      || value.excluded_families.length > 16
      || !Array.isArray(value.fallbacks)
      || value.fallbacks.length > 4) {
    throw new CliError(`${label} has invalid seat policy fields`);
  }
  const excludedFamilies = value.excluded_families.map(
    (family, index) => boundedString(
      family,
      `${label}.excluded_families[${index}]`,
      128,
    ),
  );
  if (new Set(excludedFamilies).size !== excludedFamilies.length) {
    throw new CliError(`${label}.excluded_families must contain unique values`);
  }
  const seat = {
    ...tuple,
    required: value.required,
    excluded_families: excludedFamilies,
    fallbacks: value.fallbacks.map(
      (fallback, index) => normalizeTuple(fallback, `${label}.fallbacks[${index}]`, false),
    ),
  };
  if (Object.prototype.hasOwnProperty.call(value, 'transport_fallback')) {
    seat.transport_fallback = normalizeTransportFallback(
      value.transport_fallback,
      `${label}.transport_fallback`,
    );
  }
  return seat;
}

function validateManifest(value) {
  const keys = new Set([
    'schema_version', 'artifact_type', 'logical_plan_id',
    'minimum_distinct_families', 'max_attempts_per_seat', 'seats',
  ]);
  exactKeys(value, keys, 'manifest');
  if (value.schema_version !== 1 || value.artifact_type !== 'plan_review_manifest'
      || typeof value.logical_plan_id !== 'string'
      || value.logical_plan_id.length > 256
      || !/^[A-Za-z0-9._:-]+$/.test(value.logical_plan_id)
      || !Number.isInteger(value.minimum_distinct_families)
      || value.minimum_distinct_families < 1
      || value.minimum_distinct_families > 4
      || value.max_attempts_per_seat !== 2
      || !Array.isArray(value.seats)
      || value.seats.length < 1
      || value.seats.length > 4) {
    throw new CliError('manifest identity or limits are invalid');
  }
  const seats = value.seats.map(
    (seat, index) => normalizeTuple(seat, `manifest.seats[${index}]`, true),
  );
  const ids = new Set();
  for (const seat of seats) {
    if (ids.has(seat.id)) throw new CliError(`duplicate manifest seat id: ${seat.id}`);
    ids.add(seat.id);
    for (const fallback of seat.fallbacks) {
      if (ids.has(fallback.id)) {
        throw new CliError(`duplicate seat/fallback id: ${fallback.id}`);
      }
      ids.add(fallback.id);
    }
  }
  if (new Set(seats.map((seat) => seat.family)).size < value.minimum_distinct_families) {
    throw new CliError('manifest primary panel violates minimum distinct-family count');
  }
  return {
    schema_version: 1,
    artifact_type: 'plan_review_manifest',
    logical_plan_id: value.logical_plan_id,
    minimum_distinct_families: value.minimum_distinct_families,
    max_attempts_per_seat: 2,
    seats,
  };
}

// The same-runner-dual-seat guard lives in resolve-review-loop.sh and fires when a
// reviewer-class seat is WRITTEN INTO CONFIG on the implementer's runner. The legacy CLI
// path here builds its manifest from --runner / --deep-runner without ever asking the
// resolver, so `--deep-runner grok` against a grok implementer sailed through — one
// predicate, two implementations, opposite answers on one population (<host>, 2026-09-12:
// their plan 067 lost decorrelation this way and nothing said so). Ask the resolver for
// the implementer runner and the operator's dual-seat decision, and apply the SAME rule.
function normRunner(r) { return r === 'codex-cli' ? 'codex' : r; }
function resolverField(field) {
  const script = path.join(__dirname, 'resolve-review-loop.sh');
  const r = spawnSync('bash', [script, '--field', field], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return String(r.stdout || '').trim();
}
function refuseSameRunnerAsImplementer(seats) {
  const impl = resolverField('implementer_runner');
  if (!impl || impl === 'auto') return;
  const allow = resolverField('allow_same_runner_dual_seat');
  for (const seat of seats) {
    if (normRunner(seat.runner) !== normRunner(impl)) continue;
    if (allow === 'on') {
      process.stderr.write(`dispatch-plan-review: ⚠ allow_same_runner_dual_seat is ON and the ${seat.role} seat runs on the implementer's runner '${impl}' — no runner decorrelation for this plan review.\n`);
      continue;
    }
    throw new CliError(`plan-review ${seat.role} seat runs on the implementer's own runner '${impl}': one vendor, one auth and one server-side prompt layer is not decorrelation. This is the same rule resolve-review-loop.sh applies to config-declared seats; passing the runner on the CLI does not bypass it. Pick another runner, or set allow_same_runner_dual_seat: on to accept it deliberately.`);
  }
}

function legacyManifest(opts) {
  function tuple(id, runner, model, effort, endpoint, role) {
    if (!RUNNERS.has(runner) || !EFFORTS.has(effort)) {
      throw new CliError(`legacy ${id} tuple is invalid`);
    }
    return {
      id,
      runner,
      model,
      effort,
      endpoint: endpoint || 'default',
      role,
      family: `legacy-${model}`,
      readiness_status: 'ready',
      qualification_status: 'qualified',
      required: true,
      excluded_families: [],
      fallbacks: [],
    };
  }
  const seats = [
    tuple('chair', opts.runner, opts.model, opts.effort, opts.endpoint, 'chair'),
  ];
  // `@none` is the roster convention for "native auth, no endpoint". The resolver reads it
  // as endpoint=null; forwarding it verbatim as --endpoint kills the seat at transport
  // (<host> measured both seats dying this way, 2026-09-12). Normalise to the same
  // 'default' sentinel the literal keyword already gets.
  if (opts.deepEndpoint === '@none') opts.deepEndpoint = 'default';
  if (opts.endpoint === '@none') opts.endpoint = 'default';
  const hasDeep = [opts.deepRunner, opts.deepModel, opts.deepEffort, opts.deepEndpoint]
    .some((value) => value !== undefined);
  if (hasDeep) {
    if (!opts.deepRunner || !opts.deepModel || !opts.deepEffort) {
      throw new CliError('legacy deep seat requires runner, model, and effort');
    }
    seats.push(tuple(
      'deep',
      opts.deepRunner,
      opts.deepModel,
      opts.deepEffort,
      opts.deepEndpoint,
      'deep',
    ));
  }
  refuseSameRunnerAsImplementer(seats);
  return {
    schema_version: 1,
    artifact_type: 'plan_review_manifest',
    logical_plan_id: opts.logicalPlanId || `legacy-ticket:${opts.ticket}`,
    minimum_distinct_families: 1,
    max_attempts_per_seat: 2,
    seats,
  };
}

function loadManifest(opts) {
  if (!opts.manifestFile) {
    const manifest = legacyManifest(opts);
    return {
      manifest,
      bytes: Buffer.from(`${JSON.stringify(canonical(manifest))}\n`),
      legacy: true,
    };
  }
  let parsed;
  const bytes = fs.readFileSync(opts.manifestFile);
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new CliError(`manifest is not valid JSON: ${error.message}`);
  }
  return { manifest: validateManifest(parsed), bytes, legacy: false };
}

// ---- BL-0145: topology-derived fallbacks ------------------------------------------------
// Substitution is live in reviewSeat (primary_unavailable / retry_substitution) but a manifest
// that arrives with `fallbacks: []` gave it nothing to swap in, and the topology's
// plan_review_panel / reviewer_ladder / consult_ladder were never read: one seat out of quota
// failed the whole panel (grok, 2026-10-13). A seat with NO fallbacks now gets up to
// AUTO_FALLBACK_MAX qualified, ready candidates from the topology: a family none of the primary
// seats already uses, never the same runner+model, never the implementer's runner.
//
// WHEN: only while the session has no sealed manifest copy yet (generation 1, before the seal).
// The filled manifest is what gets sealed, and every later generation reads THAT copy
// (effectiveManifest), so a topology that changes between generations cannot change a sealed
// panel. Auto-filled ids carry AUTO_FALLBACK_PREFIX so the copy can still be compared with the
// manifest file the caller passes (identity drift detection is unchanged).
const AUTO_FALLBACK_PREFIX = 'auto-fb-';
const AUTO_FALLBACK_MAX = 2;

function loadTopologyCandidates() {
  // Under the test seam the host's real ~/.autopilot is never consulted: only an explicit
  // AUTOPILOT_TOPOLOGY_FILE counts, so a suite cannot change result with the machine it runs on.
  const file = process.env.AUTOPILOT_TOPOLOGY_FILE
    || (process.env.AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS === '1'
      ? null : path.join(os.homedir(), '.autopilot', 'topology.json'));
  if (!file) return [];
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const key of ['plan_review_panel', 'reviewer_ladder', 'consult_ladder']) {
    for (const entry of Array.isArray(doc && doc[key]) ? doc[key] : []) {
      if (!entry || typeof entry.engine !== 'string' || entry.engine === ''
          || typeof entry.family !== 'string' || entry.family === ''
          || !RUNNERS.has(entry.runner) || !EFFORTS.has(entry.effort)) continue;
      const endpoint = typeof entry.endpoint === 'string' && entry.endpoint !== ''
        ? entry.endpoint : 'default';
      const id = `${entry.runner}\0${entry.engine}\0${entry.effort}\0${endpoint}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        runner: entry.runner,
        model: entry.engine,
        effort: entry.effort,
        endpoint,
        family: entry.family,
      });
    }
  }
  return out;
}

function stripAutoFallbacks(manifest) {
  return {
    ...manifest,
    seats: manifest.seats.map((seat) => ({
      ...seat,
      fallbacks: seat.fallbacks.filter((fallback) => !fallback.id.startsWith(AUTO_FALLBACK_PREFIX)),
    })),
  };
}

function enforceSameFamilyVote(manifest, opts = {}) {
  const c = familyGate.findSameFamilyVote(manifest.seats, familyGate.planSeatFamily);
  if (c) {
    const message = `same_family_vote: ${c.first.id} and ${c.second.id} (${c.family})`;
    if (!opts.allowSameFamily) throw new CliError(message, 2);
    process.stderr.write(`dispatch-plan-review: warning: ${message}\n`);
  }
}

function fillFallbacksFromTopology(manifest, opts) {
  if (opts.noTopologyFallbacks) return { manifest, added: [] };
  const needy = manifest.seats.filter((seat) => seat.fallbacks.length === 0);
  if (needy.length === 0) return { manifest, added: [] };
  const candidates = loadTopologyCandidates();
  if (candidates.length === 0) return { manifest, added: [] };
  const impl = resolverField('implementer_runner');
  const allowSameRunner = resolverField('allow_same_runner_dual_seat') === 'on';
  const takenIds = new Set();
  enforceSameFamilyVote(manifest, opts);
  for (const seat of manifest.seats) {
    takenIds.add(seat.id);
    for (const fallback of seat.fallbacks) takenIds.add(fallback.id);
  }
  const usedFamilies = new Set(manifest.seats.map((seat) => seat.family));
  const usedTuples = new Set(manifest.seats.map((seat) => `${seat.runner}\0${seat.model}`));
  const added = [];
  const seats = manifest.seats.map((seat) => {
    if (seat.fallbacks.length > 0) return seat;
    const fallbacks = [];
    for (const candidate of candidates) {
      if (fallbacks.length >= AUTO_FALLBACK_MAX) break;
      if (usedFamilies.has(candidate.family)
          || usedTuples.has(`${candidate.runner}\0${candidate.model}`)
          || seat.excluded_families.includes(candidate.family)) continue;
      if (impl && impl !== 'auto' && !allowSameRunner
          && normRunner(candidate.runner) === normRunner(impl)) continue;
      const id = `${AUTO_FALLBACK_PREFIX}${seat.id}-${fallbacks.length + 1}`.slice(0, 64);
      if (takenIds.has(id)) continue;
      const tuple = {
        id,
        runner: candidate.runner,
        model: candidate.model,
        effort: candidate.effort,
        endpoint: candidate.endpoint,
        role: seat.role,
        family: candidate.family,
        readiness_status: 'ready',
        qualification_status: 'qualified',
      };
      if (!fallbackEligible(manifest, seat, tuple, new Map())) continue;
      fallbacks.push(tuple);
      takenIds.add(id);
      usedFamilies.add(candidate.family);
      usedTuples.add(`${candidate.runner}\0${candidate.model}`);
      added.push({ seat_id: seat.id, fallback_id: id, family: candidate.family });
    }
    return fallbacks.length > 0 ? { ...seat, fallbacks } : seat;
  });
  if (added.length === 0) return { manifest, added };
  return { manifest: validateManifest({ ...manifest, seats }), added };
}

// The manifest this run actually uses. A session that already sealed a copy keeps it (it may
// carry auto-filled fallbacks); the caller's file must still describe the same panel, else the
// loaded manifest is returned unchanged and the ordinary durable-identity check refuses it.
function effectiveManifest(loaded, manifestCopy, opts) {
  if (fs.existsSync(manifestCopy)) {
    const bytes = fs.readFileSync(manifestCopy);
    let sealed;
    try {
      sealed = validateManifest(JSON.parse(bytes.toString('utf8')));
    } catch (error) {
      return { manifest: loaded.manifest, bytes: loaded.bytes, added: [] };
    }
    const stripped = JSON.stringify(canonical(stripAutoFallbacks(sealed)));
    const hasAuto = stripped !== JSON.stringify(canonical(sealed));
    const sameInput = stripped === JSON.stringify(canonical(loaded.manifest));
    if (hasAuto && sameInput) return { manifest: sealed, bytes, added: [] };
    return { manifest: loaded.manifest, bytes: loaded.bytes, added: [] };
  }
  const filled = fillFallbacksFromTopology(loaded.manifest, opts);
  if (filled.added.length === 0) {
    return { manifest: loaded.manifest, bytes: loaded.bytes, added: [] };
  }
  return {
    manifest: filled.manifest,
    bytes: Buffer.from(`${JSON.stringify(canonical(filled.manifest))}\n`),
    added: filled.added,
  };
}

function extractRubricIds(bytes) {
  const ids = new Set();
  for (const line of bytes.toString('utf8').split(/\r?\n/)) {
    const match = line.match(
      /^\s*(?:(?:#{1,6})\s*|[-*]\s*)?\[?([A-Za-z][A-Za-z0-9_-]*\d+)\]?\s*(?::|[.)-]\s|[—–]\s)/,
    );
    if (match) ids.add(match[1]);
  }
  if (ids.size === 0) throw new CliError('rubric contains no stable IDs');
  return ids;
}

function sealSpec(command, specFile, sealPath) {
  const args = command === 'seal'
    ? [RUBRIC_FREEZE, 'seal', specFile, '--out', sealPath]
    : [RUBRIC_FREEZE, 'check', specFile, sealPath, '--json'];
  const run = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (run.status !== 0) {
    throw new CliError(command === 'seal' ? 'unable to seal frozen input' : 'frozen input drifted', 3);
  }
  if (command === 'seal') {
    const sealed = JSON.parse(fs.readFileSync(sealPath, 'utf8'));
    atomicWriteJson(sealPath, sealed);
    return sealed.spec_sha256;
  }
  return JSON.parse(run.stdout).spec_sha256;
}

function withLock(directory, name, fn) {
  const handle = acquireLock(directory, name);
  try {
    return fn();
  } finally {
    releaseLock(handle);
  }
}

function loadState(statePath) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (error) {
    throw new CliError('plan-review state is unreadable', 3);
  }
  if (!state || state.version !== 2 || !Array.isArray(state.claims)) {
    throw new CliError('plan-review state has unsupported shape', 3);
  }
  return state;
}

function logicalBinding(opts, repoIdentity, manifest, sessionKey) {
  const logicalDir = path.join(opts.stateDir, 'logical');
  const logicalKey = sha256(`${repoIdentity}\0${manifest.logical_plan_id}`);
  const indexPath = path.join(logicalDir, `${logicalKey}.json`);
  return {
    logicalDir,
    logicalKey,
    indexPath,
    lockName: `${logicalKey}.lock`,
    value: {
      schema_version: 1,
      repo_identity: repoIdentity,
      logical_plan_id: manifest.logical_plan_id,
      ticket: opts.ticket,
      session_key: sessionKey,
    },
  };
}

function validateBinding(value, label) {
  const keys = new Set([
    'schema_version', 'repo_identity', 'logical_plan_id', 'ticket', 'session_key',
  ]);
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== keys.size
      || Object.keys(value).some((key) => !keys.has(key))
      || value.schema_version !== 1
      || typeof value.repo_identity !== 'string'
      || typeof value.logical_plan_id !== 'string'
      || typeof value.ticket !== 'string'
      || typeof value.session_key !== 'string'
      || !/^[0-9a-f]{64}$/.test(value.session_key)
      || value.session_key !== sha256(`${value.repo_identity}\0${value.ticket}`)) {
    throw new CliError(`${label} is unreadable`, 3);
  }
  return value;
}

function readBinding(filePath, label) {
  try {
    return validateBinding(JSON.parse(fs.readFileSync(filePath, 'utf8')), label);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`${label} is unreadable`, 3);
  }
}

function bindingFromState(statePath) {
  try {
    const state = loadState(statePath);
    return validateBinding({
      schema_version: 1,
      repo_identity: state.repo_identity,
      logical_plan_id: state.logical_plan_id,
      ticket: state.ticket,
      session_key: state.session_key,
    }, 'plan-review orphan identity');
  } catch (error) {
    return null;
  }
}

function findLogicalOrphan(opts, repoIdentity, logicalPlanId) {
  if (!fs.existsSync(opts.stateDir)) return null;
  const matches = [];
  for (const entry of fs.readdirSync(opts.stateDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'logical' || !/^[0-9a-f]{64}$/.test(entry.name)) {
      continue;
    }
    const directory = path.join(opts.stateDir, entry.name);
    const identityPath = path.join(directory, 'session-identity.json');
    const statePath = path.join(directory, 'state.json');
    let candidate = null;
    if (fs.existsSync(identityPath)) {
      try {
        candidate = readBinding(identityPath, 'plan-review orphan identity');
      } catch (error) {
        candidate = fs.existsSync(statePath) ? bindingFromState(statePath) : null;
      }
    } else if (fs.existsSync(statePath)) {
      candidate = bindingFromState(statePath);
    }
    if (candidate
        && candidate.session_key === entry.name
        && candidate.repo_identity === repoIdentity
        && candidate.logical_plan_id === logicalPlanId) {
      matches.push(candidate);
    }
  }
  if (matches.length > 1
      && new Set(matches.map((item) => item.session_key)).size > 1) {
    throw new CliError('logical plan has conflicting orphan session identities', 3);
  }
  return matches[0] || null;
}

function assertSameBinding(actual, expected) {
  if (actual.repo_identity !== expected.repo_identity
      || actual.logical_plan_id !== expected.logical_plan_id
      || actual.ticket !== expected.ticket
      || actual.session_key !== expected.session_key) {
    throw new CliError(
      `logical plan already bound to canonical ticket ${actual.ticket} (${actual.session_key})`,
      3,
    );
  }
}

function prepareLogicalBinding(binding, sessionDir) {
  let canonicalBinding = null;
  if (fs.existsSync(binding.indexPath)) {
    canonicalBinding = readBinding(binding.indexPath, 'logical plan index');
  } else {
    canonicalBinding = findLogicalOrphan(
      { stateDir: path.dirname(binding.logicalDir) },
      binding.value.repo_identity,
      binding.value.logical_plan_id,
    );
    if (canonicalBinding) {
      atomicWriteJson(binding.indexPath, canonicalBinding);
    }
  }
  if (canonicalBinding) {
    assertSameBinding(canonicalBinding, binding.value);
  }

  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const identityPath = path.join(sessionDir, 'session-identity.json');
  if (fs.existsSync(identityPath)) {
    assertSameBinding(readBinding(identityPath, 'plan-review session identity'), binding.value);
  } else {
    const statePath = path.join(sessionDir, 'state.json');
    if (fs.existsSync(statePath)) {
      const recovered = bindingFromState(statePath);
      if (!recovered) throw new CliError('plan-review orphan state identity is unreadable', 3);
      assertSameBinding(recovered, binding.value);
    }
    atomicWriteJson(identityPath, binding.value);
  }
}

function commitLogicalBinding(binding) {
  if (fs.existsSync(binding.indexPath)) {
    assertSameBinding(readBinding(binding.indexPath, 'logical plan index'), binding.value);
    return;
  }
  atomicWriteJson(binding.indexPath, binding.value);
}

const FINAL_GENERATION_PHRASES = [
  'last generation',
  'final generation',
  'final round',
  'last round',
  'no more generations',
  'this is the last',
  '審查代數到此為止',
  '不會再有下一代',
  '最後一代',
  '最後一輪',
  '最終一代',
  '到此為止',
];

function assertNoFinalGenerationLanguage(text) {
  const hay = String(text || '');
  const lower = hay.toLowerCase();
  for (const phrase of FINAL_GENERATION_PHRASES) {
    const hit = /[A-Za-z]/.test(phrase) ? lower.includes(phrase.toLowerCase()) : hay.includes(phrase);
    if (hit) throw new CliError(`reviewer instructions contain final-generation language: ${phrase}`, 3);
  }
  return hay;
}

function buildPrompt(seat, planBytes, rubricBytes, rubricIds, contextBundle = null, promptExtras = null) {
  const nonce = crypto.randomBytes(12).toString('hex');
  const extras = promptExtras || {};
  const generation = extras.generation || 1;
  const sections = extras.sections || loopConvergence.planSections(planBytes.toString('utf8'));
  const anchorTable = sections
    .map((section) => `${section.anchor}\t${section.heading || '(preamble)'}`)
    .join('\n');
  const hasChangedText = generation >= 2 && typeof extras.changedText === 'string' && extras.changedText.trim() !== '';
  const planBody = hasChangedText
    ? extras.changedText
    : planBytes.toString('utf8');
  const unchangedAnchors = hasChangedText && Array.isArray(extras.unchangedAnchors)
    ? extras.unchangedAnchors
    : [];
  const partialNote = hasChangedText && (!Array.isArray(extras.unchangedAnchors) || unchangedAnchors.length > 0)
    ? `\nPartial plan view: changed sections only.${
      unchangedAnchors.length > 0
        ? ` Unchanged sections not shown: ${unchangedAnchors.join(', ')}.`
        : ''
    }`
    : '';
  const citationRule = generation >= 2
    ? '\nD5: on an unchanged section a finding is blocking only when introduced_by_change is true and failure_scenario cites a changed section as #<anchor> (the token ends at whitespace, ")" or ",") and says how that edit causes the failure. Any other unchanged-section finding is an out-of-scope note.\n'
    : '';
  const deltaRule = generation >= 2
    ? '\nDelta review only: check whether the previous generation\'s dispositions folded correctly, and whether that fold created a new contradiction. Do not reopen items already ruled.\n'
    : '';
  const instructions = `You are the ${seat.role} seat (${seat.id}) in one frozen plan-review generation.
Review only against frozen rubric IDs: ${[...rubricIds].join(', ')}.
Do not schedule another review generation. The controller owns attempts and termination.${deltaRule}`;
  assertNoFinalGenerationLanguage(instructions + citationRule);
  return `${instructions}

Return one JSON object with only verdict and findings; do not emit Markdown or any prose outside
that object. Every finding must contain all ten keys (never omit a key and never use null):
rubric_id, class, severity, affected_surface, claim, evidence, evidence_reference,
repair, blocks_next_slice_or_immediate_integrity, cannot_defer_to_spike. The first eight keys
must be non-empty JSON strings and the last two keys must be JSON booleans. This remains true for
non-blocking findings; give them concrete evidence and a non-empty repair string such as
"No current change; follow-up only." Never use null for evidence or repair.
A finding with severity "blocking" must also carry failure_scenario: one concrete reachable scenario
(the input or state that leads to a wrong result). From generation 2 a blocking finding with an empty
or missing failure_scenario is demoted to a non-blocking note. Every finding must also carry
section_anchor, one anchor from the table below. From generation 2 it may carry introduced_by_change
(boolean).${citationRule}
Every string value must be valid RFC 8259 JSON: JSON-escape embedded double quotes, backslashes,
newlines, tabs, and other control characters; never copy raw shell quoting into a string. Before
returning, ensure a strict JSON parse would succeed; if a command example needs quoting, paraphrase
it or use single quotes inside the JSON string.
Allowed verdict values (exact strings): "READY", "CONDITIONAL", "STOP".
Allowed class values (exact strings): "decision-now", "implementation-spike", "future".
Allowed severity values (exact strings): "blocking", "non-blocking".
A finding is a blocker candidate if and only if all of these hold: rubric_id is one of the frozen rubric IDs above; class is "decision-now"; severity is "blocking"; blocks_next_slice_or_immediate_integrity is true; cannot_defer_to_spike is true.
READY is valid only when findings is empty; if any finding exists, use CONDITIONAL or STOP.

Heading anchors (use section_anchor exactly):
${anchorTable}${partialNote}

<FROZEN_RUBRIC_${nonce}>
${rubricBytes.toString('utf8')}
</FROZEN_RUBRIC_${nonce}>
<PLAN_UNDER_REVIEW_${nonce}>
${planBody}
</PLAN_UNDER_REVIEW_${nonce}>
${renderContextBlock(contextBundle, nonce)}`;
}

function testSequence() {
  const raw = process.env.AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE;
  if (!raw) return null;
  if (process.env.AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS !== '1') {
    throw new CliError('response sequence requires explicit test-seam opt-in', 4);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new CliError('response sequence is invalid JSON', 4);
  }
}

function seamEntry(sequence, seatId, attempt, legacyEnv) {
  if (sequence && Array.isArray(sequence[seatId])) return sequence[seatId][attempt - 1];
  if (attempt === 1 && process.env[legacyEnv]) return process.env[legacyEnv];
  if (attempt === 2 && process.env[legacyEnv]) return process.env[legacyEnv];
  return null;
}

// Single-quote shell escaping (' becomes '\''): one safe token per argv element, so a printed
// resume command re-runs the SAME round verbatim no matter what the original values contained.
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function sleepMilliseconds(milliseconds) {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0 || milliseconds > 10000) {
    throw new CliError('response seam delay_ms must be an integer from 0 to 10000', 4);
  }
  if (milliseconds > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  }
}

// Last ~20 lines of a runner's stderr with secrets masked, for a failed seat. The artifact used to
// keep only a stderr digest, so a refused model or a missing key reached the operator as a bare exit.
function redactedTail(text, maxLines = 20, maxBytes = 2048) {
  let redact = (value) => String(value);
  try {
    redact = require('../hooks/_shared/secret-patterns').redact;
  } catch (error) {
    // Without the shared patterns nothing is quoted: fail closed to an empty tail.
    return '';
  }
  const lines = redact(String(text || '')).split(/\r?\n/).filter((line) => line.trim() !== '');
  let tail = lines.slice(-maxLines).join('\n');
  if (Buffer.byteLength(tail, 'utf8') > maxBytes) {
    tail = Buffer.from(tail, 'utf8').subarray(-maxBytes).toString('utf8').replace(/^\uFFFD+/, '');
  }
  return tail;
}

const cnRefusedSeats = [];

function dispatchSeat(
  target,
  prompt,
  attempt,
  sequence,
  legacyEnv,
  sequenceAttempt = attempt,
  repoRoot,
  dispatchBrief,
  fleetTask = '',
) {
  // Operator gate (01M7E2A1, d-1dfcf757): restricted cloud seats need a clean brief in a fresh sandbox
  // before anything spawns (fail closed; the run then exits 2, see finish()).
  const cn = cnGate.check({
    runner: target.runner,
    model: target.model,
    endpoint: target.endpoint === 'default' ? target.runner : target.endpoint,
    files: [dispatchBrief].filter(Boolean),
    cwd: repoRoot || process.cwd(),
  });
  if (!cn.allowed) {
    cnRefusedSeats.push(target.id);
    process.stderr.write(`dispatch-plan-review: seat ${target.id} (${target.runner}/${target.model}) skipped: ${cn.line}\n`);
    const envelope = createRunnerTransportEnvelope({
      runner: target.runner,
      model: target.model,
      operation: 'plan-review',
      argv: ['cn-model-gate', target.id, String(attempt)],
      cwd: process.cwd(),
      child: { status: 2, signal: null, error: null, stdout: Buffer.alloc(0), stderr: `${cn.line}\n` },
      outcomeHints: { preconditionFailed: true },
      privateRawReference: null,
    });
    return { envelope, raw: Buffer.alloc(0), authorError: cn.line, failure: { error: cn.line, runner_stderr_tail: '' } };
  }
  const seam = seamEntry(sequence, target.id, sequenceAttempt, legacyEnv);
  if (seam) {
    if (process.env.AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS !== '1') {
      throw new CliError('response file requires explicit test-seam opt-in', 4);
    }
    const descriptor = typeof seam === 'string' ? { file: seam } : seam;
    if (descriptor.delay_ms !== undefined) sleepMilliseconds(descriptor.delay_ms);
    if (process.env.AUTOPILOT_PLAN_REVIEW_PROMPT_DUMP_DIR) {
      // Test seam only (gated above): lets a test assert what the seat prompt actually contains.
      fs.writeFileSync(
        path.join(process.env.AUTOPILOT_PLAN_REVIEW_PROMPT_DUMP_DIR, `${target.id}-${attempt}.prompt.txt`),
        prompt,
      );
    }
    const rawPath = canonicalFile(descriptor.file, 'response seam');
    const raw = fs.readFileSync(rawPath);
    const classification = descriptor.classification || 'success';
    const child = {
      status: classification === 'success' ? 0 : 1,
      signal: classification === 'interrupted' ? 'SIGTERM' : null,
      error: classification === 'unavailable' ? { code: 'ENOENT' } : null,
      stdout: raw,
      stderr: '',
    };
    const envelope = createRunnerTransportEnvelope({
      runner: target.runner,
      model: target.model,
      operation: 'plan-review',
      argv: ['test-seam', target.id, String(attempt)],
      cwd: process.cwd(),
      child,
      outcomeHints: {
        timedOut: classification === 'timeout',
        quota: classification === 'quota',
        unavailable: classification === 'unavailable',
      },
      privateRawReference: {
        kind: 'private-file',
        locator: rawPath,
        digest: sha256(raw),
      },
    });
    return { envelope, raw, authorError: null, usage: descriptor.usage };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-plan-review-'));
  fs.chmodSync(tempDir, 0o700);
  const promptPath = path.join(tempDir, 'prompt.txt');
  fs.writeFileSync(promptPath, prompt, { mode: 0o600 });
  const args = [
    '--runner', target.runner,
    '--model', target.model,
    '--prompt-file', promptPath,
    '--effort', target.effort,
    '--timeout', `${target.timeoutSeconds}s`,
  ];
  if (fleetTask) args.push('--fleet-task', fleetTask);
  if (target.endpoint !== 'default') args.push('--endpoint', target.endpoint);
  if (target.runner === 'codex') args.push('--repo-root', repoRoot);
  const childCwd = target.runner === 'codex' ? repoRoot : tempDir;
  try {
    const run = spawnSync(DISPATCH_AUTHOR, args, {
      cwd: childCwd,
      env: {
        ...process.env,
        DISPATCH_QUIET: '1',
        DISPATCH_DETACH: '0',
        AUTOPILOT_DISPATCH_ROLE: 'plan-review',
        ...(process.env.AUTOPILOT_PARENT_RUN_ID
          ? {}
          : (process.env.AUTOPILOT_FLEET_TASK && process.env.AUTOPILOT_FLEET_TASK !== 'none'
            ? { AUTOPILOT_PARENT_RUN_ID: `plan-review-${process.pid}` }
            : {})),
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    let authorEnvelope = null;
    try {
      authorEnvelope = JSON.parse(String(run.stdout || '').trim());
    } catch (error) {
      // Mechanical failure remains in the shared transport envelope.
    }
    const authorStatus = authorEnvelope && typeof authorEnvelope.status === 'string'
      ? authorEnvelope.status
      : null;
    const authorError = authorEnvelope && typeof authorEnvelope.error === 'string'
      ? authorEnvelope.error
      : null;
    const rawPath = authorEnvelope && authorEnvelope.raw_log
      ? canonicalFile(authorEnvelope.raw_log, 'dispatch-author raw_log')
      : path.join(tempDir, 'missing.raw');
    const raw = fs.existsSync(rawPath) ? fs.readFileSync(rawPath) : Buffer.alloc(0);
    // dispatch-author writes codex's stderr to the sibling `stderr` artifact next to
    // `stdout` (`raw_log`), while `run.stderr` is the wrapper's own stderr (empty on
    // authored runs and on post-exit transport gates under DISPATCH_QUIET=1).
    let stderr = run.stderr || '';
    if (target.runner === 'codex'
        && authorEnvelope
        && authorEnvelope.raw_log
        && path.basename(rawPath) === 'stdout') {
      const codexStderrPath = path.join(path.dirname(rawPath), 'stderr');
      try {
        const stat = fs.lstatSync(codexStderrPath);
        if (stat.isFile()
            && !stat.isSymbolicLink()
            && stat.nlink === 1
            && (typeof process.getuid !== 'function' || stat.uid === process.getuid())) {
          stderr = fs.readFileSync(codexStderrPath);
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    // The runner's own binary is absent (codex/agy/grok/kimi `<runner> binary not found: ...`): that is
    // the SEAT being unavailable, exactly like a quota or a dead pipe, and a fallback seat of another
    // family heals it. Classifying it as a policy precondition made reviewSeat break out of the attempt
    // loop, so a missing codex ended the panel without ever trying the topology fallbacks.
    const runnerAbsent = authorStatus === 'precondition_failed'
      && typeof authorError === 'string'
      && /\bbinary not found\b/.test(authorError);
    const policyRefuse = !runnerAbsent && (authorStatus === 'precondition_failed'
      || (Boolean(authorStatus)
        && authorStatus !== 'authored'
        && Boolean(authorError)
        && raw.length === 0
        && run.status === 2));
    const success = run.status === 0
      && authorEnvelope
      && authorEnvelope.status === 'authored'
      && authorEnvelope.runner === target.runner
      && authorEnvelope.model === target.model
      && raw.length > 0;
    const envelope = createRunnerTransportEnvelope({
      runner: target.runner,
      model: target.model,
      operation: 'plan-review',
      argv: args,
      cwd: childCwd,
      child: {
        status: success ? 0 : (Number.isInteger(run.status) ? run.status : 1),
        signal: run.signal || null,
        error: run.error || null,
        stdout: raw,
        stderr,
      },
      outcomeHints: {
        preconditionFailed: policyRefuse,
        unavailable: runnerAbsent,
      },
      privateRawReference: raw.length > 0 ? {
        kind: 'private-file',
        locator: rawPath,
        digest: sha256(raw),
      } : null,
    });
    const failure = success ? null : {
      error: authorError ? redactedTail(authorError) : null,
      runner_stderr_tail: redactedTail(run.stderr),
    };
    return {
      envelope,
      raw,
      authorError: policyRefuse ? authorError : null,
      failure,
      usage: authorEnvelope ? authorEnvelope.usage : undefined,
    };
  } finally {
    fs.rmSync(promptPath, { force: true });
    try {
      fs.rmdirSync(tempDir);
    } catch (error) {
      // A retained raw artifact can keep the private directory alive.
    }
  }
}

function fallbackEligible(manifest, seat, fallback, selectedTargets) {
  if (fallback.readiness_status !== 'ready'
      || fallback.qualification_status !== 'qualified'
      || seat.excluded_families.includes(fallback.family)) return false;
  const families = new Set(manifest.seats
    .map((candidate) => {
      if (candidate.id === seat.id) return fallback.family;
      const selected = selectedTargets.has(candidate.id)
        ? selectedTargets.get(candidate.id)
        : candidate;
      return selected ? selected.family : null;
    })
    .filter(Boolean));
  return families.size >= manifest.minimum_distinct_families;
}

function reviewSeat({
  manifest,
  seat,
  repoRoot,
  planBytes,
  rubricBytes,
  rubricIds,
  contextBundle = null,
  promptExtras = null,
  sectionAnchors = [],
  timeoutSeconds,
  timeoutExplicit,
  warnedTimeoutEfforts = new Set(),
  panel,
  sequence,
  selectedTargets,
  deadlineMs,
  clockNow,
  fleetTask = '',
}) {
  const attempts = [];
  const seenLocators = new Set();
  let selected = seat;
  let substitution = null;
  // Set when the PREVIOUS attempt died at the pipe and this seat authorizes a second transport.
  // It is not a substitution: `selected` (and therefore id/role/family/effort) is untouched, so
  // nothing downstream — least of all fallbackEligible's family arithmetic — can observe it as a
  // different reviewer.
  let transportRetry = null;
  for (let attempt = 1; attempt <= manifest.max_attempts_per_seat; attempt += 1) {
    const remainingSeconds = Math.floor((deadlineMs - clockNow()) / 1000);
    if (remainingSeconds < 1) {
      return {
        seat_id: seat.id,
        target_id: selected.id,
        runner: selected.runner,
        model: selected.model,
        family: selected.family,
        verdict: null,
        findings: [],
        attempts,
        substitution,
        exhausted: true,
        deadline_exhausted: true,
      };
    }
    if (attempt === 1 && (seat.readiness_status !== 'ready'
        || seat.qualification_status !== 'qualified')) {
      selected = seat.fallbacks.find(
        (candidate) => fallbackEligible(manifest, seat, candidate, selectedTargets),
      );
      if (!selected) break;
      selectedTargets.set(seat.id, selected);
      substitution = {
        seat_id: seat.id,
        from_id: seat.id,
        to_id: selected.id,
        attempt,
        reason: 'primary_unavailable',
      };
    } else if (attempt === 2 && transportRetry) {
      // The pipe failed, not the reviewer. Retry the SAME seat over the authorized second
      // transport and take no semantic substitution this attempt: swapping the engine here would
      // answer a transport question with a different opinion.
    } else if (attempt === 2) {
      const fallback = seat.fallbacks.find(
        (candidate) => fallbackEligible(manifest, seat, candidate, selectedTargets),
      );
      if (fallback) {
        selected = fallback;
        selectedTargets.set(seat.id, selected);
        substitution = {
          seat_id: seat.id,
          from_id: seat.id,
          to_id: fallback.id,
          attempt,
          reason: 'retry_substitution',
        };
      }
    }
    const contextBytes = contextBundle && Array.isArray(contextBundle.files)
      ? contextBundle.files.reduce((sum, file) => sum + file.bytes, 0)
      : 0;
    const payloadBytes = planBytes.length + rubricBytes.length + contextBytes;
    const scaledTimeoutSeconds = effortSeatTimeoutSeconds(selected.effort, null, payloadBytes);
    if (timeoutExplicit && timeoutSeconds < scaledTimeoutSeconds
        && !warnedTimeoutEfforts.has(selected.effort)) {
      warnedTimeoutEfforts.add(selected.effort);
      process.stderr.write(
        `dispatch-plan-review: warning: --timeout ${timeoutSeconds}s is below the payload-scaled default ${scaledTimeoutSeconds}s for effort ${selected.effort} (${payloadBytes} bytes)\n`,
      );
    }
    const bounded = {
      ...selected,
      // The transport retry overrides ONLY the pipe. effort, role, family and id come from
      // `selected` above and are deliberately not overridable here.
      ...(transportRetry ? {
        runner: transportRetry.runner,
        model: transportRetry.model,
        endpoint: transportRetry.endpoint,
      } : {}),
      timeoutSeconds: Math.min(
        effortSeatTimeoutSeconds(selected.effort, timeoutExplicit ? timeoutSeconds : null, payloadBytes),
        remainingSeconds,
      ),
    };
    const legacyEnv = seat.id === 'chair'
      ? 'AUTOPILOT_PLAN_REVIEW_RESPONSE_FILE'
      : seat.id === 'deep'
        ? 'AUTOPILOT_PLAN_REVIEW_DEEP_RESPONSE_FILE'
        : `AUTOPILOT_PLAN_REVIEW_${seat.id.toUpperCase()}_RESPONSE_FILE`;
    if (panel) panel.seatStart(seat.id, selected.id, attempt);
    const dispatchPrompt = buildPrompt(bounded, planBytes, rubricBytes, rubricIds, contextBundle, promptExtras);
    const dispatchStartedMs = Date.now();
    const dispatched = dispatchSeat(
      bounded,
      dispatchPrompt,
      attempt,
      sequence,
      legacyEnv,
      selected.id === seat.id ? attempt : 1,
      repoRoot,
      dispatchPrompt,
      fleetTask,
    );
    const attemptDurationMs = Date.now() - dispatchStartedMs;
    const normalized = normalizePlanReviewPayload({
      envelope: dispatched.envelope,
      raw: dispatched.raw,
      expected: bounded,
    });
    if (dispatched.failure) {
      const why = dispatched.failure.error || dispatched.failure.runner_stderr_tail || 'no runner output';
      process.stderr.write(
        `dispatch-plan-review: seat ${seat.id} (${bounded.runner}/${bounded.model}`
        + `${bounded.endpoint && bounded.endpoint !== 'default' ? `, endpoint ${bounded.endpoint}` : ''}) `
        + `attempt ${attempt} failed: ${why.replace(/\s*\n\s*/g, ' | ')}\n`,
      );
    }
    // Unratified salvage carry (verdict-bytes preservation, plan R3 §3). Controller-side
    // binding: provenance is recorded by the code that parsed those exact bytes.
    // g2-adjudication #0: a reused/out-of-attempt capture locator is never salvage-
    // eligible — stale bytes can carry a valid-but-wrong-generation payload.
    const reference = dispatched.envelope && dispatched.envelope.private_raw_reference
      ? dispatched.envelope.private_raw_reference
      : null;
    const locator = reference ? reference.locator : null;
    let unratified = normalized.unratified || null;
    if (unratified && (locator === null || seenLocators.has(locator))) unratified = null;
    if (locator) seenLocators.add(locator);
    attempts.push({
      seat_id: seat.id,
      target_id: selected.id,
      attempt,
      // Dual identity (KR4), emitted ONLY for a seat that declares a transport fallback. There is
      // nothing to disambiguate without one, and emitting it unconditionally would change the
      // artifact bytes of every manifest written before this field existed — which KR1 forbids.
      ...(seat.transport_fallback ? {
        logical_identity: {
          model: selected.model,
          family: selected.family,
          effort: selected.effort,
        },
      } : {}),
      ...(transportRetry ? {
        actual_transport: {
          runner: bounded.runner,
          model: bounded.model,
          endpoint: bounded.endpoint,
          reason: transportRetry.reason,
        },
      } : {}),
      transport_envelope: dispatched.envelope,
      transport_status: normalized.transport_status,
      // Runner-reported tokens only (null when the runner reports none, never a guess) and wall time.
      usage: repairRecheck.normalizeUsage(dispatched.usage),
      duration_ms: attemptDurationMs,
      ...(dispatched.authorError ? { error: dispatched.authorError } : {}),
      ...(dispatched.failure && !dispatched.authorError && dispatched.failure.error
        ? { error: dispatched.failure.error } : {}),
      ...(dispatched.failure && dispatched.failure.runner_stderr_tail
        ? { runner_stderr_tail: dispatched.failure.runner_stderr_tail } : {}),
      parser_status: normalized.parser_status,
      semantic_status: normalized.semantic_status,
      unratified_semantic_status: unratified ? 'available' : 'unavailable',
      ...(unratified ? {
        unratified: {
          payload: unratified.payload,
          parser_status: unratified.parser_status,
          attempt,
          target_id: selected.id,
          family: selected.family,
          request_digest: dispatched.envelope.request_binding.request_digest,
          raw_digest: reference.digest,
        },
      } : {}),
    });
    if (normalized.payload) {
      let payload = normalized.payload;
      let droppedFindings = [];
      if (Array.isArray(sectionAnchors) && sectionAnchors.length > 0) {
        const bound = bindSectionAnchors(
          payload.findings,
          sectionAnchors,
          attempt,
          manifest.max_attempts_per_seat,
          rubricIds,
        );
        if (bound.retry) {
          attempts[attempts.length - 1].parser_status = 'invalid_section_anchor';
          attempts[attempts.length - 1].semantic_status = 'unavailable';
          continue;
        }
        payload = { ...payload, findings: bound.findings };
        droppedFindings = bound.dropped;
      }
      return {
        seat_id: seat.id,
        target_id: selected.id,
        // The seat's logical identity, never the retry pipe: a verdict belongs to the reviewer
        // that was asked, whichever transport carried it.
        runner: selected.runner,
        model: selected.model,
        family: selected.family,
        verdict: payload.verdict,
        findings: payload.findings,
        dropped_findings: droppedFindings,
        attempts,
        substitution,
        ...(transportRetry ? { transport_retry: { ...transportRetry, attempt } } : {}),
      };
    }
    // A precondition does not heal by retrying the same or a fallback pipe.
    if (normalized.transport_status === 'precondition_failed') break;
    // Arm the second transport for the next attempt, but only when the PIPE is what failed and
    // this seat's frozen manifest authorized a specific alternative. Never inferred, never
    // defaulted, and never re-armed: one authorized transport, one retry.
    if (!transportRetry
        && seat.transport_fallback
        && seat.transport_fallback.qualification_status === 'qualified'
        && TRANSPORT_CLASS_FAILURES.has(normalized.transport_status)) {
      transportRetry = {
        runner: seat.transport_fallback.runner,
        model: seat.transport_fallback.model,
        endpoint: seat.transport_fallback.endpoint,
        reason: `transport_${normalized.transport_status}`,
      };
    }
  }
  // Carry rule (g2-adjudication #4, frozen): per-attempt records keep every admitted
  // salvage; the seat summary is null on zero salvages, an explicit conflict on ≥2
  // DISTINCT payloads, else the single payload with the provenance of the latest
  // attempt that produced it. No strict-only promotion. Authority unchanged:
  // verdict stays null, exhausted stays true.
  const salvages = attempts.filter((record) => record.unratified)
    .map((record) => record.unratified);
  const distinct = new Map();
  for (const salvage of salvages) {
    distinct.set(
      JSON.stringify({ verdict: salvage.payload.verdict, findings: salvage.payload.findings }),
      salvage,
    );
  }
  return {
    seat_id: seat.id,
    target_id: selected ? selected.id : seat.id,
    runner: selected ? selected.runner : seat.runner,
    model: selected ? selected.model : seat.model,
    family: selected ? selected.family : seat.family,
    verdict: null,
    findings: [],
    attempts,
    substitution,
    ...(transportRetry ? { transport_retry: transportRetry } : {}),
    exhausted: true,
    unratified: distinct.size === 1 ? [...distinct.values()][0] : null,
    unratified_conflict: distinct.size >= 2,
    unratified_distinct_count: distinct.size,
  };
}

function artifactPath(sessionDir, generation) {
  return path.join(sessionDir, `generation-${String(generation).padStart(2, '0')}.json`);
}

function greatestCommonDivisor(left, right) {
  let a = left;
  let b = right;
  while (b !== 0) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a;
}

function growthRatioValue(planBytes, baselineBytes) {
  if (!Number.isSafeInteger(planBytes) || planBytes < 1
      || !Number.isSafeInteger(baselineBytes) || baselineBytes < 1) {
    throw new CliError('plan growth ratio requires non-empty safe byte counts', 3);
  }
  const divisor = greatestCommonDivisor(planBytes, baselineBytes);
  return {
    numerator: planBytes / divisor,
    denominator: baselineBytes / divisor,
  };
}

function publicArtifact(base) {
  return redactLocators(base);
}

function firstPreconditionPolicyReason(seatReviews) {
  for (const seat of seatReviews) {
    if (!seat.exhausted) continue;
    for (const record of seat.attempts) {
      if (record.transport_status !== 'precondition_failed') continue;
      const detail = typeof record.error === 'string' ? record.error : '';
      return `seat ${seat.seat_id} precondition_failed: ${detail}`.slice(0, 512);
    }
  }
  return null;
}

// BL-0296: the resumable (non-terminal) override exists so an author-side precondition
// failure — which the operator can fix and re-run on the same generation — does not burn
// the logical id. Two things disqualify it:
//   - an exhausted seat that died on anything other than a precondition (that failure is
//     not author-side fixable), including a seat carrying a salvaged payload or a salvage
//     conflict, since that payload is review output already in hand;
//   - any seat that completed a review. A non-exhausted seat is a completedReview
//     (its verdict is published in reviewer_verdicts), even when it answered READY
//     with an empty findings array or no findings array at all — the verdict itself
//     is review content, so the logical id is spent and the round stays terminal.
function isResumablePreconditionPanel(seatReviews) {
  for (const seat of seatReviews) {
    if (seat.exhausted) {
      if (seat.attempts.length === 0) return false;
      if (!seat.attempts.every((record) => record.transport_status === 'precondition_failed')) return false;
      if (seat.unratified || seat.unratified_conflict) return false;
    } else {
      // Non-exhausted seats are completedReviews: a verdict was produced and
      // published, so the logical id is spent even with zero findings.
      return false;
    }
  }
  return true;
}

function policyArtifact(context, reason, details = {}) {
  return {
    schema_version: 1,
    artifact_type: 'plan_review_artifact',
    ticket: context.opts.ticket,
    logical_plan_id: context.manifest.logical_plan_id,
    session_id: context.opts.sessionId,
    session_key: context.sessionKey,
    generation: context.opts.generation,
    verdict: 'STOP',
    semantic_verdict: null,
    terminal: true,
    policy_reason: reason,
    rubric_sha256: context.rubricSha,
    manifest_sha256: context.manifestSha,
    context_sha256: context.contextSha,
    plan_sha256: context.planSha,
    ...context.provenance,
    growth_ratio: context.growthRatioValue || { numerator: 1, denominator: 1 },
    growth_warning: Boolean(context.growthWarning),
    transport_status: 'policy_stop',
    attempts: [],
    substitutions: [],
    reviewer_verdicts: [],
    findings: [],
    backlog_candidates: [],
    accepted_blocker_count: 0,
    repair_authorized: false,
    next_generation: null,
    reviewed_at: context.now.toISOString(),
    ...details,
  };
}

function artifactExitCode(artifact) {
  if (artifact.transport_status === 'transport_exhausted') return 4;
  // A zero-seat growth refusal is resumable (same session, --confirm-growth), never terminal:
  // exit 2 is the CLI-refusal class, not the STOP/terminal class (3). Checked before the
  // verdict test because the refusal artifact still carries verdict STOP from policyArtifact.
  if (artifact.policy_reason === 'plan_growth_hard_stop' && artifact.terminal === false) return 2;
  if (artifact.verdict === 'STOP') return 3;
  return 0;
}

function emitPlanStage(opts, stage, sha, detail) {
  try {
    require('./lib/stage-event').emitStage({
      taskId: opts.fleetTask || '',
      stage,
      sha,
      detail,
      repoRoot: opts.repoRoot,
    });
  } catch (error) {
    process.stderr.write(`stage-event: ${error.message}\n`);
  }
}

function finish(payload, code) {
  // One synchronous fs.writeSync of the WHOLE payload, then process.exit. An async
  // process.stdout.write plus an immediate process.exit can lose tail bytes when the
  // pipe is large or the host is loaded (observed: artifacts >8192 bytes cut at exact
  // 4096 multiples, red mainline 01M9E7214EB4450HE5XH3CGBDT). fs.writeSync loops
  // internally until the buffer is consumed; nothing is left in the libuv queue for
  // process.exit to skip.
  const payloadBytes = Buffer.from(`${JSON.stringify(publicArtifact(payload), null, 2)}\n`);
  let written = 0;
  while (written < payloadBytes.length) {
    const bytes = fs.writeSync(1, payloadBytes, written, payloadBytes.length - written);
    if (!bytes) break;
    written += bytes;
  }
  process.exit(cnRefusedSeats.length > 0 ? 2 : code);
}

function createClock(nowOverride) {
  const actualStartedAt = Date.now();
  const logicalStartedAt = nowOverride === undefined
    ? actualStartedAt
    : Date.parse(nowOverride);
  return {
    now: () => logicalStartedAt + (Date.now() - actualStartedAt),
  };
}

function claimOwner(sessionDir, nonce) {
  return currentOwner(directoryInode(sessionDir), 'session_inode', nonce);
}

function claimOwnerLiveness(claim, sessionDir) {
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)
      || !exactOwner(claim.owner, 'session_inode')
      || claim.owner.nonce !== claim.claim_id) {
    return 'unknown';
  }
  return ownerLiveness(claim.owner, directoryInode(sessionDir), 'session_inode');
}

function crashAt(testPoint) {
  const requested = process.env.AUTOPILOT_TEST_PLAN_REVIEW_CRASH_AT;
  if (requested !== testPoint) return;
  if (process.env.AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS !== '1') {
    throw new CliError('crash point requires explicit test-seam opt-in', 4);
  }
  process.exit(86);
}

/**
 * Controlled post-claim failures must not leave an in-flight claim that the next
 * invocation would misclassify as orphaned transport exhaustion. Unexpected
 * crashes intentionally leave the claim for dead-owner recovery.
 */
function abortInFlightClaim(sessionDir, statePath, claimId, reason) {
  withLock(sessionDir, '.claim.lock', () => {
    if (!fs.existsSync(statePath)) return;
    const state = loadState(statePath);
    if (!state || !state.active_claim || state.active_claim.claim_id !== claimId) return;
    state.active_claim = null;
    const claim = state.claims.find((item) => item.claim_id === claimId);
    if (claim && claim.status === 'in-flight') {
      claim.status = 'aborted';
      claim.abort_reason = String(reason || 'controlled_post_claim_failure').slice(0, 512);
    }
    atomicWriteJson(statePath, state);
  });
}

function exitControlledError(error) {
  process.stderr.write(`dispatch-plan-review: ${error.message}\n`);
  process.exit(error instanceof CliError ? error.exitCode : 2);
}

// plan_unregistered refusal (shares the exact registry lookup with
// scripts/check-plan-graduation.js's own plan_unregistered gate — see that script's
// planIndexRegistration/registerTemplateRow, required lazily here the same way that
// script itself lazily requires check-backlog-entries.js). A plan under docs/plans/
// (not _archive) must have an INDEX row whose Version is literally `active`; auto-allowed
// (no refusal at all) when the target repo has no docs/projects/INDEX.md — a scratch or
// consumer repo that never adopted the registry — or when --allow-unregistered is passed.
function checkPlanRegistration(opts) {
  if (opts.allowUnregistered) return;
  const repoRoot = opts.repoRoot;
  const plansRel = LAYOUT.pathFor(repoRoot, 'plans_dir');
  const indexRel = LAYOUT.pathFor(repoRoot, 'projects_index');
  const plansDir = path.join(repoRoot, plansRel);
  const indexPath = path.join(repoRoot, indexRel);
  if (!fs.existsSync(indexPath)) return;
  const rel = path.relative(plansDir, opts.planFile);
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || !rel.endsWith('.md')) {
    return; // not directly under the plans dir (e.g. a sidecar dir, or outside plansDir) — out of scope
  }
  const stem = rel.slice(0, -3);
  const gate = require(path.join(__dirname, 'check-plan-graduation.js'));
  const registration = gate.planIndexRegistration(repoRoot, stem, indexRel);
  if (!registration.indexExists || registration.activeRow) return;
  const row = gate.registerTemplateRow(repoRoot, plansDir, path.join(plansDir, '_archive'), stem);
  throw new CliError(
    `plan_unregistered: ${plansRel}/${stem}.md has no ${indexRel} row with Version `
    + `"active" — paste: ${row}  (or pass --allow-unregistered for a scratch/consumer repo)`
  );
}

// ---- --repair-recheck: the generation-cap repair recheck (lib/repair-recheck.js) ------------------
// Input: the immutable generation-2 artifact (terminal, generation_cap_requires_depth_0_adjudication)
// and the repaired plan. Output: a NEW artifact `<plan stem>.g2-recheck.json` (the generation-2 artifact
// and the session state are never written). All blockers fixed -> READY / generation_cap_repair_recheck_passed;
// any not_fixed -> CONDITIONAL / generation_cap_requires_depth_0_adjudication listing ONLY the not_fixed
// blockers; an invalid answer, no cross-family seat or a transport failure -> CONDITIONAL, nothing frozen.
const SECTION_CAP_CHARS = 6000;

function planSections(planText) {
  const lines = planText.split('\n');
  const heads = [];
  lines.forEach((line, index) => {
    const match = /^(#{1,6})\s+(.*)$/.exec(line);
    if (match) heads.push({ level: match[1].length, title: match[2].trim(), index });
  });
  return heads.map((head, i) => {
    let end = lines.length;
    for (let j = i + 1; j < heads.length; j += 1) {
      if (heads[j].level <= head.level) { end = heads[j].index; break; }
    }
    return { ...head, text: lines.slice(head.index, end).join('\n') };
  });
}

// The repaired section(s) a blocker's affected_surface points at: a dotted section number ("2.7",
// "Section 2.7", "§2.7") or a phase token ("P1") found in a heading. Empty string when none is located.
function repairedSectionFor(sections, surface) {
  const wanted = new Set();
  for (const match of String(surface || '').matchAll(/\b(\d+\.\d+(?:\.\d+)*)\b/g)) wanted.add(match[1]);
  const phases = [...String(surface || '').matchAll(/\bP\d+\b/g)].map((match) => match[0]);
  const picked = sections.filter((section) => {
    const num = /^(?:§\s*)?(?:Section\s+)?(\d+(?:\.\d+)*)[.)\s]/.exec(section.title);
    if (num && wanted.has(num[1])) return true;
    return phases.some((phase) => new RegExp(`\\b${phase}\\b`).test(section.title));
  });
  return picked.map((section) => section.text).join('\n\n').slice(0, SECTION_CAP_CHARS);
}

function recheckCandidates(manifest, opts = {}) {
  const out = [];
  enforceSameFamilyVote(manifest, opts);
  for (const seat of manifest.seats) {
    for (const candidate of [seat, ...(seat.fallbacks || [])]) {
      if (candidate.readiness_status === 'ready' && candidate.qualification_status === 'qualified') {
        out.push({
          id: `recheck_${candidate.id}`,
          runner: candidate.runner,
          model: candidate.model,
          effort: candidate.effort,
          endpoint: candidate.endpoint || 'default',
          family: candidate.family,
        });
      }
    }
  }
  return out;
}

function parseRecheckArgs(argv) {
  const flags = new Map([
    ['--repair-recheck', 'artifact'],
    ['--dispositions', 'dispositions'],
    ['--plan-file', 'planFile'],
    ['--manifest-file', 'manifestFile'],
    ['--implementer-family', 'implementerFamily'],
    ['--repo-root', 'repoRoot'],
    ['--timeout', 'timeout'],
    ['--out', 'out'],
  ]);
  const opts = { timeout: '5m' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const key = flags.get(arg);
    if (!key) throw new CliError(`--repair-recheck mode does not accept ${arg}`);
    if (index + 1 >= argv.length || argv[index + 1] === '') throw new CliError(`${arg} requires a non-empty value`);
    opts[key] = argv[++index];
  }
  for (const key of ['artifact', 'planFile', 'manifestFile', 'implementerFamily']) {
    if (!opts[key]) throw new CliError(`--repair-recheck needs --repair-recheck <g2-artifact>, --plan-file, --manifest-file and --implementer-family (missing ${key})`);
  }
  opts.repoRoot = canonicalDirectory(opts.repoRoot || process.cwd(), '--repo-root');
  opts.planFile = resolvePlanFile(opts.planFile, opts.repoRoot, '--plan-file');
  opts.artifact = canonicalFile(opts.artifact, '--repair-recheck');
  opts.manifestFile = canonicalFile(opts.manifestFile, '--manifest-file');
  opts.timeoutSeconds = parseTimeoutSeconds(opts.timeout);
  opts.implementerFamilies = opts.implementerFamily.split(',').map((f) => f.trim()).filter(Boolean);
  return opts;
}

async function runRepairRecheck(argv) {
  const opts = parseRecheckArgs(argv);
  let source;
  try {
    source = JSON.parse(fs.readFileSync(opts.artifact, 'utf8'));
  } catch (error) {
    throw new CliError(`generation-2 artifact is not valid JSON: ${error.message}`);
  }
  if (!source || source.artifact_type !== 'plan_review_artifact' || source.generation !== 2
      || source.terminal !== true
      || (source.policy_reason !== repairRecheck.POLICY_ADJUDICATION
        && !(opts.dispositions && source.policy_reason === 'generation_cap_with_accepted_blockers'))
      || !Array.isArray(source.findings)) {
    throw new CliError(`--repair-recheck needs a terminal generation-2 artifact with policy_reason ${repairRecheck.POLICY_ADJUDICATION}`, 3);
  }
  const planBytes = fs.readFileSync(opts.planFile);
  if (sha256(planBytes) === source.plan_sha256) {
    throw new CliError('plan_unchanged: the plan file is byte-identical to the one generation 2 reviewed; nothing was repaired', 3);
  }
  const planText = planBytes.toString('utf8');
  let submittedDispositions;
  let findings = source.findings;
  if (opts.dispositions) {
    let decisions;
    try {
      decisions = loadDispositionFile(opts.dispositions, { logicalPlanId: source.logical_plan_id, generation: 2 });
      findings = source.findings.map((finding) => ({ ...finding }));
      for (const finding of findings.filter((item) => item.candidate_blocker)) {
        const decision = decisions.get(finding.fingerprint);
        if (!decision) throw new TypeError(`Finding '${finding.fingerprint}' has no disposition`);
        if (!['accepted_blocker', 'rejected'].includes(decision.disposition)) {
          throw new TypeError(`Finding '${finding.fingerprint}' has invalid disposition '${decision.disposition}'`);
        }
      }
      applyDispositions(findings, decisions);
    } catch (error) {
      if (error instanceof TypeError) throw new CliError(error.message, 3);
      throw error;
    }
    submittedDispositions = findings.filter((finding) => finding.candidate_blocker)
      .map((finding) => ({ fingerprint: finding.fingerprint, ...decisions.get(finding.fingerprint) }));
  }
  const blockers = findings.filter((finding) => finding.candidate_blocker
    && (opts.dispositions ? finding.disposition === 'accepted_blocker' : finding.disposition == null));
  if (blockers.length === 0) throw new CliError('generation-2 artifact lists no open blocker candidates; nothing to recheck', 3);
  const manifest = loadManifest({ manifestFile: opts.manifestFile }).manifest;
  const sections = planSections(planText);
  let needsFullPlan = false;
  const items = blockers.map((finding) => {
    const repaired = repairedSectionFor(sections, finding.affected_surface);
    if (!repaired) needsFullPlan = true;
    return {
      id: finding.fingerprint,
      original: `${finding.claim}\n(surface: ${finding.affected_surface})`,
      repair: finding.repair,
      repaired: repaired || '(no section located by surface; see the FULL PLAN block)',
    };
  });
  const nonce = crypto.randomBytes(12).toString('hex');
  const candidates = recheckCandidates(manifest, opts);
  const planSeam = testSequence();
  const run = await repairRecheck.runRecheck({
    kind: 'plan',
    blockers: items,
    seats: candidates,
    implementerFamilies: opts.implementerFamilies,
    familyOf: (seat) => seat.family,
    nonce,
    appendix: needsFullPlan ? planText : '',
    ask: (seat, prompt) => {
      const startedMs = Date.now();
      const target = {
        ...seat,
        timeoutSeconds: effortSeatTimeoutSeconds(seat.effort, opts.timeoutSeconds, prompt.length),
      };
      const dispatched = dispatchSeat(target, prompt, 1, planSeam, 'AUTOPILOT_PLAN_REVIEW_RECHECK_RESPONSE_FILE', 1, opts.repoRoot);
      const durationMs = Date.now() - startedMs;
      const ok = dispatched.envelope.outcome.classification === 'success' && dispatched.raw.length > 0;
      return {
        ok,
        text: dispatched.raw.toString('utf8'),
        usage: dispatched.usage,
        duration_ms: durationMs,
        error: dispatched.authorError || (dispatched.failure && dispatched.failure.error) || dispatched.envelope.outcome.classification,
      };
    },
  });
  const passed = run.status === 'passed';
  const notFixedIds = new Set(run.not_fixed_ids);
  const listed = run.status === 'failed'
    ? blockers.filter((finding) => notFixedIds.has(finding.fingerprint))
    : (passed ? [] : blockers);
  const reasonById = new Map(run.results.map((result) => [result.id, result.reason]));
  const artifact = {
    ...source,
    verdict: passed ? 'READY' : 'CONDITIONAL',
    semantic_verdict: passed ? 'READY' : 'CONDITIONAL',
    terminal: true,
    policy_reason: passed
      ? repairRecheck.POLICY_PASSED
      : (run.status === 'failed' ? repairRecheck.POLICY_ADJUDICATION : `recheck_${run.status}`),
    repair_authorized: false,
    next_generation: null,
    plan_sha256: sha256(planBytes),
    ...planProvenance(opts, planBytes),
    // Only the blockers still needing the PM: not_fixed ones (or all of them when the recheck could
    // not answer). Fixed blockers and non-blocking findings stay in the immutable generation-2 artifact.
    findings: listed.map((finding) => ({
      ...finding,
      recheck_reason: reasonById.get(finding.fingerprint) || null,
    })),
    backlog_candidates: [],
    recheck: {
      ...repairRecheck.recheckBlock(run),
      source_artifact_sha256: sha256(fs.readFileSync(opts.artifact)),
      ...(opts.dispositions ? { submitted_dispositions: submittedDispositions } : {}),
    },
    usage: run.usage,
    duration_ms: run.duration_ms,
    reviewed_at: new Date().toISOString(),
  };
  const outPath = opts.out
    ? path.resolve(opts.out)
    : `${opts.planFile.replace(/\.md$/, '')}.g2-recheck.json`;
  atomicWriteJson(outPath, artifact);
  // Same synchronous whole-buffer emission as finish(): async write + immediate exit
  // can truncate large artifacts on a loaded host (01M9E7214EB4450HE5XH3CGBDT).
  const payloadBytes = Buffer.from(`${JSON.stringify(publicArtifact(artifact), null, 2)}\n`);
  let written = 0;
  while (written < payloadBytes.length) {
    const bytes = fs.writeSync(1, payloadBytes, written, payloadBytes.length - written);
    if (!bytes) break;
    written += bytes;
  }
  process.exit(cnRefusedSeats.length > 0 ? 2 : (passed ? 0 : (run.status === 'failed' ? 0 : 5)));
}

// Version 2 prior checks without a usable --prior-checks-file: the documented bounded recheck. Every carried blocker goes
// to a seat of a family other than depth-0's; an unusable answer is retried once on the next cross-family seat. The answer
// is wrapped in the same evidence envelope a file would carry and validated by the same function, so the checker re-derives
// it identically. Synchronous like the rest of main(); returns {results, evidence, error}.
const PRIOR_CHECK_SEAT_TRIES = 2;

function runPlanPriorChecks({ opts, manifest, sessionDir, priorBlockers, planText, planSha }) {
  const details = new Map();
  for (let g = opts.generation - 1; g >= 1; g -= 1) {
    let earlier;
    try { earlier = JSON.parse(fs.readFileSync(artifactPath(sessionDir, g), 'utf8')); } catch (error) { continue; }
    for (const finding of earlier.findings || []) if (!details.has(finding.fingerprint)) details.set(finding.fingerprint, finding);
  }
  const sections = planSections(planText);
  const anchorSections = loopConvergence.planSections(planText);
  const sectionByAnchor = new Map(anchorSections.map((section) => [section.anchor, section.text]));
  let needsFullPlan = false;
  const items = priorBlockers.map((blocker) => {
    const finding = details.get(blocker.id) || {};
    const byAnchor = blocker.anchor && sectionByAnchor.has(blocker.anchor)
      ? sectionByAnchor.get(blocker.anchor).slice(0, SECTION_CAP_CHARS)
      : '';
    const repaired = byAnchor || repairedSectionFor(sections, finding.affected_surface);
    if (!repaired) needsFullPlan = true;
    const refuted = blocker.kind === 'refuted';
    return {
      id: blocker.id,
      kind: blocker.kind,
      original: `${refuted
        ? '(REJECTED candidate: answer refutation_holds when the rejection stands, refutation_fails when the claim is right) '
        : ''}${finding.claim || '(claim text unavailable)'}\n(surface: ${finding.affected_surface || 'unknown'})`,
      repair: finding.repair,
      repaired: repaired || '(no section located by surface; see the FULL PLAN block)',
    };
  });
  const candidates = recheckCandidates(manifest, opts);
  const { eligible, excluded } = repairRecheck.eligibleSeats(candidates, [familyGate.DEPTH0_FAMILY], (seat) => seat.family);
  assertNoFinalGenerationLanguage(repairRecheck.recheckControllerText('plan'));
  const prompt = repairRecheck.buildPrompt({
    kind: 'plan', items, nonce: crypto.randomBytes(12).toString('hex'), appendix: needsFullPlan ? planText : '',
  });
  const planSeam = testSequence();
  const roster = candidates.map((seat) => ({ seat_id: seat.id, family: seat.family }));
  const excludedSeats = excluded.map((entry) => ({ seat_id: entry.seat_id !== undefined ? entry.seat_id : entry.id, family: entry.family }));
  let error = 'no recheck seat of a family other than the implementer\'s is available';
  let status = 'no_seat';
  for (const seat of eligible.slice(0, PRIOR_CHECK_SEAT_TRIES)) {
    // test seams are explicit: an unscripted seat is unavailable, never a real runner call
    if (process.env.AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS === '1'
      && !seamEntry(planSeam, seat.id, 1, 'AUTOPILOT_PLAN_REVIEW_RECHECK_RESPONSE_FILE')) {
      status = 'unavailable';
      error = `recheck seat ${seat.id} has no scripted response`;
      continue;
    }
    const dispatched = dispatchSeat(
      { ...seat, timeoutSeconds: effortSeatTimeoutSeconds(seat.effort, opts.timeoutSeconds, prompt.length) },
      prompt, 1, planSeam, 'AUTOPILOT_PLAN_REVIEW_RECHECK_RESPONSE_FILE', 1, opts.repoRoot,
    );
    if (dispatched.envelope.outcome.classification !== 'success' || dispatched.raw.length === 0) {
      status = 'unavailable';
      error = dispatched.authorError || (dispatched.failure && dispatched.failure.error) || dispatched.envelope.outcome.classification;
      continue;
    }
    const checked = planConvergence.validatePriorChecks({
      plan_sha256: planSha,
      seat: { seat_id: seat.id, family: seat.family },
      roster,
      excluded_seats: excludedSeats,
      raw: dispatched.raw.toString('utf8'),
    }, { planSha256: planSha, priorBlockers, depth0Family: familyGate.DEPTH0_FAMILY });
    if (checked.results) return { ...checked, status: 'passed' };
    status = 'invalid';
    error = checked.error;
  }
  return { results: null, evidence: null, status, error };
}

function main() {
  let opts;
  try {
    if (process.argv.includes('--repair-recheck')) return reportFatal(runRepairRecheck(process.argv.slice(2)));
    opts = parseArgs(process.argv.slice(2));
    checkPlanRegistration(opts);
    // The plan is read exactly once; the same Buffer feeds provenance, --expect-revision,
    // plan_sha256 and the seat prompts.
    var planBytes = fs.readFileSync(opts.planFile);
    // The PM Console Fleet-Task admission gate (resolvePmGate) was removed on PM ruling
    // 2026-12-19 (01MA7Q5280E081C83MCY7SBA7E): it only blocked. Plan reads below are unchanged.
    var provenance = planProvenance(opts, planBytes);
    checkExpectedRevision(opts, provenance);
    if (process.env.AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS === '1' && process.env.AUTOPILOT_TEST_AFTER_PLAN_READ) {
      spawnSync('sh', ['-c', process.env.AUTOPILOT_TEST_AFTER_PLAN_READ], { stdio: 'ignore' }); // test seam: mutate the file after the read
    }
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`dispatch-plan-review: ${error.message}\n${usage()}\n`);
      process.exit(error.exitCode);
    }
    throw error;
  }
  const loaded = loadManifest(opts);
  const repoIdentity = canonicalRepoIdentity(opts.repoRoot);
  const sessionKey = sha256(`${repoIdentity}\0${opts.ticket}`);
  const sessionDir = path.join(opts.stateDir, sessionKey);
  const statePath = path.join(sessionDir, 'state.json');
  const rubricSeal = path.join(sessionDir, 'rubric-seal.json');
  const manifestCopy = path.join(sessionDir, 'manifest.json');
  const manifestSeal = path.join(sessionDir, 'manifest-seal.json');
  // BL-0145: generation 1 fills empty fallbacks from the topology BEFORE the seal below; later
  // generations read the sealed copy back, so the panel cannot change under a sealed session.
  const effective = effectiveManifest(loaded, manifestCopy, opts);
  const manifest = effective.manifest;
  const planReviewRunner = (manifest.seats && manifest.seats[0] && manifest.seats[0].runner) || 'claude';
  const _aeeEmitter = createEmitter({ role: 'plan-review', runner: planReviewRunner });
  _aeeEmitter.accepted();
  process.on('exit', (code) => _aeeEmitter.ended(code));
  const manifestSha = sha256(effective.bytes);
  for (const added of effective.added) {
    process.stderr.write(`dispatch-plan-review: seat ${added.seat_id} had no fallbacks; added ${added.fallback_id} (family ${added.family}) from the topology\n`);
  }
  enforceSameFamilyVote(manifest, opts);
  for (const seat of manifest.seats) {
    if (seat.required && seat.fallbacks.length === 0) {
      process.stderr.write(`dispatch-plan-review: warning: required seat has no fallback: ${seat.id} (a failed first attempt cannot be substituted)\n`);
    }
  }
  if (planBytes.length === 0 || planBytes.toString('utf8').trim() === '') {
    throw new CliError('plan file must contain non-whitespace content');
  }
  const rubricBytes = fs.readFileSync(opts.rubricFile);
  const planSha = sha256(planBytes);
  const rubricSha = sha256(rubricBytes);
  const rubricIds = extractRubricIds(rubricBytes);
  let contextBundle;
  try {
    contextBundle = loadContextFiles(opts.contextFiles, {
      repoRoot: opts.repoRoot,
      excluded: [opts.planFile, opts.rubricFile, opts.manifestFile, opts.dispositionFile],
    });
  } catch (error) {
    if (error instanceof CliError || error.exitCode) {
      process.stderr.write(`dispatch-plan-review: ${error.message}\n`);
      process.exit(error.exitCode);
    }
    throw error;
  }
  const contextSha = contextBundle ? contextBundle.sha256 : null;
  const contextPaths = contextBundle ? contextBundle.files.map((file) => file.path) : [];
  let contextResealed = false;
  const contextCopy = path.join(sessionDir, 'context.json');
  const contextSeal = path.join(sessionDir, 'context-seal.json');
  const clock = createClock(opts.now);
  const generationStartedMs = Date.now();
  const now = new Date(clock.now());
  const claimId = crypto.randomBytes(16).toString('hex');
  const binding = logicalBinding(opts, repoIdentity, manifest, sessionKey);
  let state;
  let growthRatio = 1;
  let growthWarning = false;
  let growthConfirmation = null;
  let panelChangeRecord = null;
  const context = {
    opts,
    manifest,
    sessionKey,
    manifestSha,
    rubricSha,
    planSha,
    provenance,
    now,
    growthRatioValue: { numerator: 1, denominator: 1 },
    growthWarning,
    contextSha,
  };

  let early = null;
  withLock(binding.logicalDir, binding.lockName, () => {
    prepareLogicalBinding(binding, sessionDir);
    withLock(sessionDir, '.claim.lock', () => {
      if (!fs.existsSync(statePath)) {
        if (opts.generation !== 1) throw new CliError('new session must acquire generation 1', 3);
        if (opts.policyVersion !== 2) {
          throw new CliError('policy_version_1_freeze_refused: new plan-review sessions freeze policy version 2; --policy-version 1 only resumes a frozen version-1 session', 3);
        }
        fs.writeFileSync(manifestCopy, effective.bytes, { mode: 0o600 });
        if (contextBundle) {
          fs.writeFileSync(contextCopy, contextBundle.manifestBytes, { mode: 0o600 });
          if (sealSpec('seal', contextCopy, contextSeal) !== contextSha) {
            throw new CliError('frozen context seal mismatch', 3);
          }
        }
        if (sealSpec('seal', opts.rubricFile, rubricSeal) !== rubricSha
            || sealSpec('seal', manifestCopy, manifestSeal) !== manifestSha) {
          throw new CliError('frozen rubric/manifest seal mismatch', 3);
        }
        state = {
          version: 2,
          session_key: sessionKey,
          repo_identity: repoIdentity,
          logical_plan_id: manifest.logical_plan_id,
          ticket: opts.ticket,
          rubric_sha256: rubricSha,
          manifest_sha256: manifestSha,
          context_sha256: contextSha,
          context_paths: contextPaths,
          context_versions: contextBundle
            ? [{
              generation: 1,
              context_sha256: contextSha,
              files: contextBundle.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
            }]
            : [],
          baseline_plan_sha256: planSha,
          baseline_plan_bytes: planBytes.length,
          started_at: now.toISOString(),
          deadline_at: new Date(now.getTime() + opts.maxWallSeconds * 1000).toISOString(),
          max_generations: opts.maxGenerations,
          policy_version: opts.policyVersion,
          max_wall_seconds: opts.maxWallSeconds,
          growth_warn_ratio: opts.growthWarnRatio,
          growth_stop_ratio: opts.growthStopRatio,
          next_generation: 1,
          active_claim: null,
          terminal: false,
          terminal_verdict: null,
          repair_authorized: false,
          claims: [],
          artifacts: [],
        };
        atomicWriteJson(statePath, state);
        emitPlanStage(opts, 'plan/frozen', planSha, `${opts.planFile}@${planSha}`);
        crashAt('after_session_init');
      } else {
        state = loadState(statePath);
      }
      // The context PATH SET is frozen; the content of those files may change between generations
      // (the author folds findings into a reviewed context file) and is then resealed as a new version.
      let sealedPaths = state.context_paths;
      if (!Array.isArray(sealedPaths)) {
        // State written before context_paths existed: no context means an empty set; otherwise the
        // set is unknown and the current one is accepted once and recorded.
        if ((state.context_sha256 || null) === null) sealedPaths = [];
        else sealedPaths = contextBundle ? contextPaths : ['<sealed, not re-presented>'];
      }
      if (JSON.stringify(sealedPaths) !== JSON.stringify(contextPaths)) {
        throw new CliError('frozen context drifted: --context-file path set differs from the sealed session', 3);
      }
      if ((state.context_sha256 || null) !== contextSha) {
        contextResealed = true;
      }
      if (state.repo_identity !== repoIdentity
          || state.session_key !== sessionKey
          || state.ticket !== opts.ticket
          || state.logical_plan_id !== manifest.logical_plan_id
          || state.rubric_sha256 !== rubricSha
          || !Number.isSafeInteger(state.baseline_plan_bytes)
          || state.baseline_plan_bytes < 1) {
        throw new CliError('durable identity or frozen rubric/manifest drifted', 3);
      }
      if (sealSpec('check', opts.rubricFile, rubricSeal) !== rubricSha) {
        throw new CliError('frozen rubric/manifest drifted', 3);
      }
      if (state.manifest_sha256 !== manifestSha) {
        if (!opts.panelChangeReason || !fs.existsSync(manifestCopy)) {
          throw new CliError('durable identity or frozen rubric/manifest drifted', 3);
        }
        if (sealSpec('check', manifestCopy, manifestSeal) !== state.manifest_sha256) {
          throw new CliError('frozen rubric/manifest drifted', 3);
        }
        const prevManifest = validateManifest(JSON.parse(fs.readFileSync(manifestCopy, 'utf8')));
        if (JSON.stringify(canonical({ ...prevManifest, seats: [] }))
            !== JSON.stringify(canonical({ ...manifest, seats: [] }))) {
          throw new CliError('durable identity or frozen rubric/manifest drifted', 3);
        }
        panelChangeRecord = {
          reason: opts.panelChangeReason,
          previous_panel: prevManifest.seats.map((seat) => seat.id),
          new_panel: manifest.seats.map((seat) => seat.id),
          generation: opts.generation,
          at: now.toISOString(),
        };
        fs.writeFileSync(manifestCopy, effective.bytes, { mode: 0o600 });
        if (sealSpec('seal', manifestCopy, manifestSeal) !== manifestSha) {
          throw new CliError('frozen rubric/manifest seal mismatch', 3);
        }
        state.manifest_sha256 = manifestSha;
        atomicWriteJson(statePath, state);
      } else if (sealSpec('check', manifestCopy, manifestSeal) !== manifestSha) {
        throw new CliError('frozen rubric/manifest drifted', 3);
      }
      if (contextSha && !contextResealed && sealSpec('check', contextCopy, contextSeal) !== contextSha) {
        throw new CliError('frozen context drifted', 3);
      }
      commitLogicalBinding(binding);
      if (state.terminal) {
        throw new CliError(
          `ticket_session_already_terminal: ${state.logical_plan_id} ${state.terminal_verdict} `
          + `(ticket ${state.ticket}; plan-review session already terminal; 0 seat calls made, `
          + 'the verdict is the earlier one - re-review needs a new logical_plan_id and ticket)',
          3,
        );
      }
      if (!Number.isInteger(state.max_generations)
          || state.max_generations < 1
          || state.max_generations > repairRecheck.generationCapFor(state.policy_version || 1, 'plan')) {
        throw new CliError('durable generation ceiling is invalid', 3);
      }
      if (!opts.policyVersionExplicit && (state.policy_version || 1) !== opts.policyVersion) {
        // inherit the frozen version (and its ceiling) when resuming
        opts.policyVersion = state.policy_version || 1;
        const frozenCap = repairRecheck.generationCapFor(opts.policyVersion, 'plan');
        if (opts.generation > frozenCap) throw new CliError(`generation exceeds hard cap ${frozenCap}`, 3);
      }
      if (!opts.maxGenerationsExplicit) opts.maxGenerations = state.max_generations;
      if ((state.policy_version || 1) !== opts.policyVersion) {
        throw new CliError(`--policy-version ${opts.policyVersion} differs from the session's frozen policy version ${state.policy_version || 1}`, 3);
      }
      if (opts.maxGenerations > state.max_generations) {
        throw new CliError('max-generations cannot broaden the frozen session ceiling', 3);
      }
      if (opts.maxGenerations < state.max_generations) {
        state.max_generations = opts.maxGenerations;
        atomicWriteJson(statePath, state);
      }

      growthRatio = planBytes.length / state.baseline_plan_bytes;
      growthWarning = growthRatio >= state.growth_warn_ratio;
      context.growthRatioValue = growthRatioValue(planBytes.length, state.baseline_plan_bytes);
      context.growthWarning = growthWarning;

      if (state.active_claim) {
        const liveness = claimOwnerLiveness(state.active_claim, sessionDir);
        if (liveness === 'live') {
          throw new CliError('plan-review generation is already claimed by a live owner', 3);
        }
        if (liveness !== 'dead') {
          throw new CliError('active plan-review claim owner is unverifiable', 3);
        }
        const orphan = state.active_claim;
        early = {
          ...policyArtifact(context, 'orphaned_active_claim_transport_exhausted'),
          session_id: orphan.session_id,
          generation: orphan.generation,
          plan_sha256: orphan.plan_sha256,
          verdict: 'CONDITIONAL',
          semantic_verdict: null,
          transport_status: 'transport_exhausted',
        };
        const outPath = artifactPath(sessionDir, orphan.generation);
        if (fs.existsSync(outPath)) {
          throw new CliError('orphaned claim conflicts with an existing generation artifact', 3);
        }
        atomicWriteJson(outPath, early);
        state.active_claim = null;
        state.artifacts.push(outPath);
        const claim = state.claims.find((item) => item.claim_id === orphan.claim_id);
        if (!claim || claim.status !== 'in-flight') {
          throw new CliError('orphaned claim journal is inconsistent', 3);
        }
        claim.status = 'transport-exhausted';
        claim.artifact = outPath;
        claim.attempt_count = manifest.max_attempts_per_seat * manifest.seats.length;
        claim.attempt_accounting = 'unknown_conservatively_exhausted';
        state.terminal = true;
        state.terminal_verdict = early.verdict;
        state.terminal_reason = early.policy_reason;
        atomicWriteJson(statePath, state);
        return;
      }

      if (state.next_generation > state.max_generations
          || opts.generation > state.max_generations) {
        early = {
          ...policyArtifact(context, 'caller_generation_cap_reached'),
          verdict: 'CONDITIONAL',
          semantic_verdict: 'CONDITIONAL',
        };
      } else if (opts.generation !== state.next_generation) {
        throw new CliError(
          `generation ${opts.generation} cannot acquire; next is ${state.next_generation}`,
          3,
        );
      }
      if (contextBundle && (contextResealed || !Array.isArray(state.context_paths))) {
        const priorFiles = fs.existsSync(contextCopy)
          ? JSON.parse(fs.readFileSync(contextCopy, 'utf8')).files.map((file) => ({ path: file.path, sha256: file.sha256 }))
          : [];
        if (!Array.isArray(state.context_versions)) {
          state.context_versions = [{ generation: 1, context_sha256: state.context_sha256, files: priorFiles }];
        }
        state.context_paths = contextPaths;
        if (contextResealed) {
          const previousByPath = new Map(priorFiles.map((file) => [file.path, file.sha256]));
          const changed = contextBundle.files
            .filter((file) => previousByPath.get(file.path) !== file.sha256)
            .map((file) => file.path);
          fs.writeFileSync(contextCopy, contextBundle.manifestBytes, { mode: 0o600 });
          if (sealSpec('seal', contextCopy, contextSeal) !== contextSha) {
            throw new CliError('frozen context seal mismatch', 3);
          }
          state.context_sha256 = contextSha;
          state.context_versions.push({
            generation: opts.generation,
            context_sha256: contextSha,
            files: contextBundle.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
          });
          process.stderr.write(`dispatch-plan-review: context resealed for generation ${opts.generation}: changed ${changed.join(', ')}\n`);
        }
        atomicWriteJson(statePath, state);
      }
      if (!early && clock.now() >= Date.parse(state.deadline_at)) {
        context.now = new Date(clock.now());
        early = policyArtifact(context, 'wall_clock_expired');
      }
      if (!early && growthRatio > state.growth_stop_ratio) {
        // PM ruling A (01M9E7214EB4450HE5XH3CGBDT): a growth stop is depth-0's call, not a terminal
        // lock. --confirm-growth "<reason>" admits the round (the reason is recorded in the
        // generation artifact as growth_confirmation); without it the refusal is resumable —
        // zero seats, no terminal lock, and the resume command printed below re-runs this round.
        if (opts.confirmGrowth) {
          growthConfirmation = { reason: opts.confirmGrowth, growth_ratio: context.growthRatioValue };
          process.stderr.write(`dispatch-plan-review: --confirm-growth accepted: growth ${context.growthRatioValue.numerator}/${context.growthRatioValue.denominator} confirmed by depth-0; the round proceeds as an ordinary review\n`);
        } else {
          const ratio = context.growthRatioValue;
          early = {
            ...policyArtifact(context, 'plan_growth_hard_stop'),
            // Resumable, not terminal: the round consumed zero seats (see the header comment).
            terminal: false,
            semantic_verdict: null,
            growth_confirmation: null,
          };
          if (opts.policyVersion === 2 && state.convergence) {
            // the growth refusal is a handoff: attach the derived block so the receipt lists the
            // open items, but do NOT advance state.convergence — no seat consumed content, so the
            // session is left exactly as it was (the refusal writes no state).
            const derivedGrowth = planConvergence.derivePlanConvergence({
              generation: opts.generation,
              findings: [],
              planText: planBytes.toString('utf8'),
              planSha256: planSha,
              rubricIds,
              state: state.convergence,
              priorCheckResults: null,
              handoffReason: 'plan_growth_hard_stop',
              handoffThreshold: {
                growth_ratio: ratio,
                growth_stop_ratio: state.growth_stop_ratio,
              },
            });
            early = { ...early, policy_version: 2, convergence: derivedGrowth.block };
          }
          // The resume line replays the COMPLETE current argv, each token single-quote escaped, so
          // pasting it re-runs exactly this round (the old line dropped every option that was not
          // ticket/session/generation, left <reason> unquoted so a shell read it as redirection,
          // and glued a period onto the command). It lives on its OWN line, so the line itself
          // never carries a trailing period.
          const resumeTokens = ['node', 'scripts/dispatch-plan-review.js', ...process.argv.slice(2)];
          if (!resumeTokens.includes('--confirm-growth')) resumeTokens.push('--confirm-growth', '<reason>');
          const line = resumeTokens.map(shellQuote).join(' ');
          process.stderr.write(`dispatch-plan-review: plan_growth_hard_stop: plan grew ${ratio.numerator}/${ratio.denominator} versus the frozen baseline (${state.baseline_plan_bytes} bytes), past the stop ratio ${state.growth_stop_ratio}. `
            + '0 seats dispatched; this refusal is NOT terminal — the same session stays resumable. '
            + `Depth-0 confirms the growth by re-running this exact round with --confirm-growth '<reason>':\n${line}\n`
            + 'Replace <reason> with the confirmation text. The reason is recorded in the generation artifact (growth_confirmation). Never raise the growth ratios.\n');
        }
      }

      if (!early && (opts.policyVersion === 2 ? opts.generation >= 2 : opts.generation === 2) && !state.repair_authorized) {
        const previous = JSON.parse(fs.readFileSync(artifactPath(sessionDir, opts.generation - 1), 'utf8'));
        const decisions = loadDispositionFile(opts.dispositionFile, {
          logicalPlanId: manifest.logical_plan_id,
          generation: opts.generation - 1,
        });
        if (!decisions) throw new CliError('generation 2 requires depth-0 disposition input', 3);
        applyDispositions(previous.findings, decisions);
        const unresolved = unresolvedCandidateFingerprints(previous.findings);
        if (unresolved.length > 0) {
          throw new CliError(
            'generation 2 requires disposition for every blocker candidate',
            3,
          );
        }
        const accepted = previous.findings.filter(
          (finding) => finding.disposition === 'accepted_blocker',
        );
        if (opts.policyVersion === 2 && state.convergence) {
          // depth-0 has now ruled on the previous generation's candidates: a rejected one becomes a refuted blocker,
          // one ruled not blocking leaves the open set.
          const prevRows = (((previous.convergence || {}).findings) || []);
          const folded = planConvergence.foldDeferredRulings({
            priorBlockers: state.convergence.prior_blockers,
            findings: previous.findings,
            rows: prevRows,
          });
          state.convergence.prior_blockers = folded;
        }
        // Version 2: an unverified refutation (or any carried open blocker) keeps the loop going even with zero new accepts.
        const carriesOpen = opts.policyVersion === 2 && state.convergence && state.convergence.prior_blockers.length > 0;
        if (accepted.length === 0 && !carriesOpen) {
          early = {
            ...policyArtifact(context, 'no_accepted_blocker_authorizes_generation_2'),
            verdict: 'CONDITIONAL',
            semantic_verdict: 'CONDITIONAL',
          };
        } else {
          state.repair_authorized = true;
          state.accepted_blocker_fingerprints = accepted.map((finding) => finding.fingerprint);
        }
      }
      if (early) {
        // A resumable refusal (terminal:false — the zero-seat growth stop) leaves the session
        // exactly as it was: no lock, no claim, no convergence mutation. The refusal artifact
        // still prints and exits, and the same round can be re-run with --confirm-growth.
        if (early.terminal === false) {
          return;
        }
        state.terminal = true;
        state.terminal_verdict = early.verdict;
        state.terminal_reason = early.policy_reason;
        const outPath = path.join(sessionDir, `terminal-${early.policy_reason}.json`);
        atomicWriteJson(outPath, early);
        state.artifacts.push(outPath);
        atomicWriteJson(statePath, state);
        return;
      }
      const claim = {
        claim_id: claimId,
        generation: opts.generation,
        session_id: opts.sessionId,
        claimed_at: now.toISOString(),
        plan_sha256: planSha,
        manifest_sha256: manifestSha,
        owner: claimOwner(sessionDir, claimId),
      };
      state.active_claim = claim;
      state.claims.push({ ...claim, status: 'in-flight' });
      atomicWriteJson(statePath, state);
    });
  });
  if (early) {
    const receiptSha = sha256(JSON.stringify(early));
    emitPlanStage(opts, `plan/review-gen${opts.generation}`, receiptSha, `${early.verdict} receipt=${receiptSha}`);
    finish(early, artifactExitCode(early));
  }
  crashAt('after_claim');
  // Stage graph (plan §2.7 writers): entering a real review round (a claim is held). Fail-open.
  stageWrite({ to: 'plan-review' });

  // Validate disposition shape/identity before dispatch when possible so a bad
  // file cannot acquire a durable claim and then escape through the outer catch.
  // Fingerprint binding still runs after findings exist (applyDispositions).
  if (opts.generation === 1 && opts.dispositionFile) {
    try {
      loadDispositionFile(opts.dispositionFile, {
        logicalPlanId: manifest.logical_plan_id,
        generation: 1,
      });
    } catch (error) {
      if (error instanceof CliError || error instanceof TypeError) {
        abortInFlightClaim(sessionDir, statePath, claimId, error.message);
        exitControlledError(error);
      }
      throw error;
    }
  }

  let panel = null;
  try {
    const deadlineMs = Date.parse(state.deadline_at);
    const sequence = testSequence();
    let priorCriticalSeatIds = [];
    if (opts.generation >= 2) {
      try {
        const previousArtifact = JSON.parse(fs.readFileSync(artifactPath(sessionDir, opts.generation - 1), 'utf8'));
        for (const finding of previousArtifact.findings || []) {
          const blocking = finding.candidate_blocker === true || finding.severity === 'blocking' || finding.severity === 'Critical';
          if (!blocking) continue;
          for (const provenance of finding.provenance || []) {
            if (provenance && provenance.seat_id && !priorCriticalSeatIds.includes(provenance.seat_id)) {
              priorCriticalSeatIds.push(provenance.seat_id);
            }
          }
        }
      } catch (error) {
        priorCriticalSeatIds = [];
      }
    }
    const seatChoice = planConvergence.selectPlanReviewSeats({
      generation: opts.generation,
      seats: manifest.seats.map((seat) => ({ id: seat.id, family: seat.family })),
      priorCriticalSeatIds,
      depth0Family: familyGate.DEPTH0_FAMILY,
    });
    if (seatChoice.mode === 'single' && !seatChoice.chosen_seat) {
      throw new CliError('generation >= 3 needs one cross-family seat and the manifest has none', 3);
    }
    const reviewSeats = seatChoice.mode === 'single'
      ? manifest.seats.filter((seat) => seat.id === seatChoice.chosen_seat)
      : manifest.seats;
    const seatSelectionRecord = {
      mode: seatChoice.mode,
      chosen_seat: seatChoice.chosen_seat,
      reason: seatChoice.reason,
      seats: manifest.seats.map((seat) => ({ id: seat.id, family: seat.family })),
      prior_critical_seat_ids: priorCriticalSeatIds,
      depth0_family: familyGate.DEPTH0_FAMILY,
    };
    const selectedTargets = new Map(reviewSeats.map((seat) => [seat.id, seat]));
    panel = createPanelManifest({
      ticket: opts.ticket,
      logicalPlanId: manifest.logical_plan_id,
      generation: opts.generation,
      sessionKey,
      startedAt: state.started_at,
      deadlineAt: state.deadline_at,
      seats: reviewSeats,
      now: clock.now,
    });
    let convergenceNext = null;
    const seatReviews = [];
    const warnedTimeoutEfforts = new Set();
    enforceSameFamilyVote(manifest, opts);
    const planText = planBytes.toString('utf8');
    const curSections = loopConvergence.planSections(planText);
    const sectionAnchors = curSections.map((section) => section.anchor);
    let changedText = null;
    let unchangedAnchors = [];
    if (opts.generation >= 2 && state.convergence && Array.isArray(state.convergence.sections)) {
      const changedAnchors = loopConvergence.changedLoci(state.convergence.sections, curSections);
      const candidateText = curSections
        .filter((section) => changedAnchors.has(section.anchor))
        .map((section) => section.text)
        .join('\n');
      if (candidateText.trim() !== '') {
        changedText = candidateText;
        unchangedAnchors = curSections
          .filter((section) => !changedAnchors.has(section.anchor))
          .map((section) => section.anchor);
      }
    }
    const promptExtras = {
      generation: opts.generation,
      sections: curSections,
      changedText: opts.generation >= 2 ? changedText : null,
      unchangedAnchors: opts.generation >= 2 && changedText ? unchangedAnchors : [],
    };
    // Policy version 2, generation >= 2: run prior-checks BEFORE dispatching panel seats.
    // When prior-checks go unanswered (no_seat / invalid / unavailable), emit a terminal cap
    // handoff artifact (prior_checks_unanswered) immediately without dispatching review seats.
    let priorCheckResults = null;
    let priorCheckEvidence = null;
    let priorChecksUnanswered = false;
    const carriedBlockers = (state.convergence || {}).prior_blockers || [];
    if (opts.policyVersion === 2 && opts.generation >= 2 && carriedBlockers.length > 0) {
      const unanswered = (why) => process.stderr.write(`dispatch-plan-review: ${JSON.stringify({ prior_checks: 'unanswered', source: why.source, error: why.error })}\n`);
      let checked = null;
      if (opts.priorChecksFile) {
        try {
          checked = planConvergence.validatePriorChecks(JSON.parse(fs.readFileSync(opts.priorChecksFile, 'utf8')), {
            planSha256: planSha,
            priorBlockers: carriedBlockers,
            depth0Family: familyGate.DEPTH0_FAMILY,
          });
        } catch (error) {
          // an unreadable or malformed file is a structured refusal, never a stack trace
          checked = { results: null, evidence: null, error: `prior checks file unusable: ${error.code || error.name}` };
        }
        if (!checked.results) unanswered({ source: 'file', error: checked.error });
      }
      if (!checked || !checked.results) {
        checked = runPlanPriorChecks({
          opts, manifest, sessionDir, priorBlockers: carriedBlockers, planText, planSha,
        });
        if (!checked.results) unanswered({ source: 'recheck', error: checked.error });
      }
      if (checked.results) {
        priorCheckResults = checked.results;
        priorCheckEvidence = checked.evidence;
      } else {
        priorChecksUnanswered = true;
      }
    }
    if (!priorChecksUnanswered) {
      for (const seat of reviewSeats) {
        const seatReview = reviewSeat({
          panel,
          manifest,
          seat,
          repoRoot: opts.repoRoot,
          planBytes,
          rubricBytes,
          rubricIds,
          contextBundle,
          promptExtras,
          sectionAnchors,
          timeoutSeconds: opts.timeoutSeconds,
          timeoutExplicit: opts.timeoutExplicit === true,
          warnedTimeoutEfforts,
          sequence,
          selectedTargets,
          deadlineMs,
          clockNow: clock.now,
          fleetTask: /^[0-9A-HJKMNP-TV-Z]{26}$/.test(opts.fleetTask || '') ? opts.fleetTask : '',
        });
        panel.seatSettle(seat.id, seatReview.exhausted
          ? {
            status: 'failed',
            // A seat with no attempt was never dispatched (no eligible target / precondition);
            // calling it transport_exhausted makes an exit-4 run look like a pipe failure.
            transportStatus: seatReview.deadline_exhausted
              ? 'deadline_exhausted'
              : (seatReview.attempts.length === 0 ? 'not_dispatched' : 'transport_exhausted'),
            unratifiedAvailable: Boolean(seatReview.unratified),
          }
          : { status: 'done', transportStatus: 'success' });
        seatReviews.push(seatReview);
        if (seatReview.exhausted) selectedTargets.set(seat.id, null);
      }
    }
    const attempts = seatReviews.flatMap((seat) => seat.attempts);
    const substitutions = seatReviews
      .map((seat) => seat.substitution)
      .filter(Boolean);
    const completedReviews = seatReviews.filter((seat) => !seat.exhausted);
    const requiredExhausted = seatReviews.filter((seat) => {
      const policy = manifest.seats.find((candidate) => candidate.id === seat.seat_id);
      return seat.exhausted && policy.required;
    });
    const familyCount = new Set(completedReviews.map((seat) => seat.family)).size;
    // Aggregation preservation (verdict-bytes preservation; destruction point verified
    // at the required_seat_transport_exhausted branch, which previously destroyed
    // COMPLETED seats' verdicts+findings when a DIFFERENT required seat died —
    // the 2026-08-20 incident class). Explicitly non-semantic: no consumer may derive
    // authority from it; semantic_verdict/exit codes unchanged.
    const unratifiedObservations = [
      ...completedReviews.map((seat) => ({
        kind: 'completed_seat_review',
        seat_id: seat.seat_id,
        target_id: seat.target_id,
        family: seat.family,
        verdict: seat.verdict,
        findings: seat.findings,
      })),
      ...seatReviews.filter((seat) => seat.exhausted && seat.unratified).map((seat) => ({
        kind: 'salvaged_payload',
        seat_id: seat.seat_id,
        target_id: seat.target_id,
        family: seat.family,
        attempt: seat.unratified.attempt,
        parser_status: seat.unratified.parser_status,
        request_digest: seat.unratified.request_digest,
        raw_digest: seat.unratified.raw_digest,
        payload: seat.unratified.payload,
      })),
      ...seatReviews.filter((seat) => seat.exhausted && seat.unratified_conflict).map((seat) => ({
        kind: 'salvage_conflict',
        seat_id: seat.seat_id,
        target_id: seat.target_id,
        family: seat.family,
        distinct_count: seat.unratified_distinct_count,
      })),
    ];
    context.now = new Date(clock.now());
    let artifact;
    if (priorChecksUnanswered) {
      const derived = planConvergence.derivePlanConvergence({
        generation: opts.generation,
        findings: [],
        planText,
        planSha256: planSha,
        rubricIds,
        state: state.convergence || null,
        priorCheckResults: null,
        priorCheckEvidence: null,
        handoffReason: null,
        handoffThreshold: { max_generations: state.max_generations },
      });
      convergenceNext = derived.next;
      artifact = {
        ...policyArtifact(context, 'prior_checks_unanswered'),
        verdict: 'CONDITIONAL',
        semantic_verdict: 'CONDITIONAL',
        transport_status: 'complete',
        policy_version: loopConvergence.POLICY_VERSION,
        convergence: derived.block,
        ...(growthConfirmation ? { growth_confirmation: growthConfirmation } : {}),
        ...(panelChangeRecord ? { panel_change: panelChangeRecord } : {}),
        ...(seatSelectionRecord ? { seat_selection: seatSelectionRecord } : {}),
        dropped_findings: [],
      };
    } else if (clock.now() >= deadlineMs || seatReviews.some((seat) => seat.deadline_exhausted)) {
      artifact = {
        ...policyArtifact(context, 'wall_clock_expired'),
        attempts,
        substitutions,
        reviewer_verdicts: completedReviews.map((seat) => ({
          seat_id: seat.seat_id,
          target_id: seat.target_id,
          family: seat.family,
          verdict: seat.verdict,
        })),
      };
    } else if (requiredExhausted.length > 0) {
      const preconditionReason = firstPreconditionPolicyReason(requiredExhausted);
      const resumable = Boolean(preconditionReason) && isResumablePreconditionPanel(seatReviews);
      artifact = {
        ...policyArtifact(
          context,
          preconditionReason || 'required_seat_transport_exhausted',
        ),
        // Author-side precondition failure is fixable before any seat consumed
        // review content: do not burn the logical id — leave the session
        // resumable on this same generation (BL-0296). A mixed panel (some seat
        // already reviewed, or a seat that died on something other than a
        // precondition) is not resumable and stays terminal.
        ...(resumable ? { terminal: false, next_generation: opts.generation } : {}),
        verdict: 'CONDITIONAL',
        semantic_verdict: null,
        transport_status: 'transport_exhausted',
        attempts,
        substitutions,
        ...(unratifiedObservations.length ? { unratified_observations: unratifiedObservations } : {}),
      };
    } else if (familyCount < (seatChoice.mode === 'single' ? 1 : manifest.minimum_distinct_families)) {
      const preconditionReason = firstPreconditionPolicyReason(seatReviews);
      const resumable = Boolean(preconditionReason) && isResumablePreconditionPanel(seatReviews);
      artifact = {
        ...policyArtifact(
          context,
          preconditionReason || 'panel_family_diversity_exhausted',
        ),
        // Same resumable rule as requiredExhausted above (BL-0296). This branch is the
        // sharper case: it publishes reviewer_verdicts from completedReviews, so going
        // non-terminal while seats already hold review content would hand the operator a
        // resumable round whose findings the next round silently re-earns.
        ...(resumable ? { terminal: false, next_generation: opts.generation } : {}),
        // Public verdict stays CONDITIONAL for schema consumers; transport
        // exhaustion has no semantic plan verdict.
        verdict: 'CONDITIONAL',
        semantic_verdict: null,
        transport_status: 'transport_exhausted',
        attempts,
        substitutions,
        reviewer_verdicts: completedReviews.map((seat) => ({
          seat_id: seat.seat_id,
          target_id: seat.target_id,
          family: seat.family,
          verdict: seat.verdict,
        })),
        ...(unratifiedObservations.length ? { unratified_observations: unratifiedObservations } : {}),
      };
    } else {
      let findings = normalizeAndDedupeFindings(completedReviews, rubricIds);
      const decisions = opts.generation === 1
        ? loadDispositionFile(opts.dispositionFile, {
          logicalPlanId: manifest.logical_plan_id,
          generation: 1,
        })
        : null;
      findings = applyDispositions(findings, decisions, {
        legacyAutoAdmit: loaded.legacy,
      });
      // Post-admission, generation 2 only: a blocker with no reachable scenario is a note.
      demoteNoReachableScenario(findings, opts.generation, opts.policyVersion);
      const accepted = findings.filter((finding) => finding.disposition === 'accepted_blocker');
      const unresolved = unresolvedCandidateFingerprints(findings);
      // Preserve whether any blocker candidates existed before disposition. Fully
      // dispositioned zero-accept sets must not leak READY merely because seats
      // also reported READY — READY is reserved for runs with no blocker candidates.
      const hadBlockerCandidates = findings.some((finding) => finding.candidate_blocker);
      const allReady = completedReviews.every((seat) => seat.verdict === 'READY');
      const atGenerationCap = opts.generation >= state.max_generations;
      let verdict;
      let terminal;
      let reason;
      // Authorize repair only when every blocker candidate has a disposition and
      // at least one was accepted. Partial disposition must not open generation 2.
      let repairAuthorized = accepted.length > 0 && unresolved.length === 0;
      if (atGenerationCap) {
        terminal = true;
        repairAuthorized = false;
        if (accepted.length > 0 && unresolved.length === 0) {
          verdict = 'STOP';
          reason = 'generation_cap_with_accepted_blockers';
        } else if (unresolved.length > 0 && !loaded.legacy) {
          verdict = 'CONDITIONAL';
          reason = 'generation_cap_requires_depth_0_adjudication';
        } else {
          // Zero-accept at cap: READY only when no blocker candidates existed.
          verdict = (allReady && !hadBlockerCandidates) ? 'READY' : 'CONDITIONAL';
          reason = opts.generation === 2
            ? 'generation_2_terminal'
            : 'caller_generation_cap_terminal';
        }
      } else if (unresolved.length > 0 && !loaded.legacy) {
        // Incomplete disposition (or none): every candidate still needs depth-0.
        verdict = 'CONDITIONAL';
        terminal = false;
        reason = 'depth_0_adjudication_required';
        repairAuthorized = false;
      } else if (accepted.length > 0) {
        verdict = 'CONDITIONAL';
        terminal = false;
        reason = 'accepted_blockers_authorize_generation_2';
      } else if (allReady && !hadBlockerCandidates) {
        // No blocker candidates and all seats READY → terminal READY.
        verdict = 'READY';
        terminal = true;
        reason = 'no_accepted_blockers';
      } else {
        // Fully dispositioned with zero accepts (including rejected blocker
        // candidates) or non-READY seats → terminal CONDITIONAL. Do not emit
        // depth_0_adjudication_required once no candidates remain unresolved.
        verdict = 'CONDITIONAL';
        terminal = true;
        reason = 'nonblocking_conditional';
      }
      // Policy version 2: open-blocker accounting (lib/loop-convergence.js) decides whether the loop stops.
      let convergenceBlock = null;
      if (opts.policyVersion === 2) {
        const derived = planConvergence.derivePlanConvergence({
          generation: opts.generation,
          findings,
          planText,
          planSha256: planSha,
          rubricIds,
          state: state.convergence || null,
          priorCheckResults,
          priorCheckEvidence,
          // a caller ceiling below the hard cap is a handoff: the outcome becomes cap, never a continue that cannot freeze
          handoffReason: opts.generation >= state.max_generations && state.max_generations < repairRecheck.generationCapFor(opts.policyVersion, 'plan') ? 'caller_generation_cap' : null,
          handoffThreshold: { max_generations: state.max_generations },
        });
        convergenceBlock = derived.block;
        convergenceNext = derived.next;
        const decided = planConvergence.stopDecision({
          generation: opts.generation,
          maxGenerations: state.max_generations,
          base: { verdict, terminal, reason, repairAuthorized },
          outcome: derived.block.outcome,
          allReady,
          openCount: derived.block.open.count,
          handoffReason: derived.block.handoff_reason,
        });
        ({ verdict, terminal, reason, repairAuthorized } = decided);
      }
      // Cross-family rule (see lib/review-family-gate.js): a passing READY needs a reviewed seat outside
      // Claude's family. Claude-only panels downgrade to the non-passing CONDITIONAL; only a sourced
      // --same-family-exception keeps READY, and it is recorded in the artifact.
      const famEval = familyGate.evaluatePlan(completedReviews);
      let recordedException = null;
      if (!famEval.cross_family) {
        if (opts.sameFamilyException) {
          recordedException = opts.sameFamilyException;
        } else if (verdict === 'READY') {
          verdict = 'CONDITIONAL';
          terminal = true;
          reason = 'no_cross_family_seat';
          repairAuthorized = false;
          process.stderr.write(`dispatch-plan-review: no_cross_family_seat: reviewed seat families [${famEval.seat_families.join(', ')}] include none other than ${famEval.depth0_family}; verdict is CONDITIONAL, not READY. Review with a seat of another family, or pass --same-family-exception "<d-xxxxxxxx|fleet message id>: <reason>".\n`);
        }
      }
      artifact = {
        schema_version: 1,
        artifact_type: 'plan_review_artifact',
        ticket: opts.ticket,
        logical_plan_id: manifest.logical_plan_id,
        session_id: opts.sessionId,
        session_key: sessionKey,
        generation: opts.generation,
        verdict,
        semantic_verdict: verdict,
        terminal,
        policy_reason: reason,
        rubric_sha256: rubricSha,
        manifest_sha256: manifestSha,
        context_sha256: contextSha,
        plan_sha256: planSha,
        ...provenance,
        growth_ratio: context.growthRatioValue,
        growth_warning: growthWarning,
        ...(growthConfirmation ? { growth_confirmation: growthConfirmation } : {}),
        transport_status: 'complete',
        attempts,
        substitutions,
        reviewer_verdicts: completedReviews.map((seat) => ({
          seat_id: seat.seat_id,
          target_id: seat.target_id,
          family: seat.family,
          runner: seat.runner,
          model: seat.model,
          verdict: seat.verdict,
        })),
        ...(recordedException ? { same_family_exception: recordedException } : {}),
        ...(panelChangeRecord ? { panel_change: panelChangeRecord } : {}),
        findings,
        backlog_candidates: backlogCandidates(findings),
        dropped_findings: completedReviews.flatMap((seat) => (seat.dropped_findings || []).map((entry) => ({
          seat_id: seat.seat_id,
          ...entry,
        }))),
        accepted_blocker_count: accepted.length,
        repair_authorized: repairAuthorized,
        ...(convergenceBlock ? { policy_version: 2, convergence: convergenceBlock } : {}),
        ...(convergenceBlock && convergenceBlock.cap_action ? { cap_action: convergenceBlock.cap_action } : {}),
        ...(seatSelectionRecord ? { seat_selection: seatSelectionRecord } : {}),
        next_generation: terminal ? null : opts.generation + 1,
        reviewed_at: context.now.toISOString(),
      };
    }

    // Per-generation totals over every reviewer attempt of this run (usage null when none reported any).
    artifact.usage = repairRecheck.sumUsage(attempts.map((attempt) => attempt.usage));
    artifact.duration_ms = Date.now() - generationStartedMs;
    withLock(sessionDir, '.claim.lock', () => {
      state = loadState(statePath);
      if (!state.active_claim || state.active_claim.claim_id !== claimId) {
        throw new CliError('active plan-review claim changed before completion', 3);
      }
      const outPath = artifactPath(sessionDir, opts.generation);
      atomicWriteJson(outPath, artifact);
      panel.end(artifact.verdict);
      state.active_claim = null;
      if (convergenceNext) state.convergence = convergenceNext;
      state.artifacts.push(outPath);
      const claim = state.claims.find((item) => item.claim_id === claimId);
      if (claim) {
        claim.status = artifact.transport_status === 'transport_exhausted'
          ? 'transport-exhausted'
          : 'complete';
        claim.artifact = outPath;
        claim.attempt_count = attempts.length;
      }
      if (artifact.terminal) {
        state.terminal = true;
        state.terminal_verdict = artifact.verdict;
        state.terminal_reason = artifact.policy_reason;
      } else {
        // A resumable artifact may pin next_generation (precondition_failed
        // reruns the same generation); others advance to the next one.
        state.next_generation = Number.isInteger(artifact.next_generation)
          ? artifact.next_generation
          : opts.generation + 1;
        state.repair_authorized = artifact.repair_authorized;
      }
      atomicWriteJson(statePath, state);
      const isAdjudicatedPass = artifact.terminal
        && artifact.verdict === 'CONDITIONAL'
        && (
          artifact.policy_reason === 'nonblocking_conditional'
          || artifact.policy_reason === 'generation_2_terminal'
          || artifact.policy_reason === 'caller_generation_cap_terminal'
        );
      if (artifact.terminal && (artifact.verdict === 'READY' || isAdjudicatedPass)) {
        const planAbsPath = path.isAbsolute(opts.planFile)
          ? opts.planFile
          : path.resolve(opts.repoRoot, opts.planFile);
        const planStem = path.basename(planAbsPath, path.extname(planAbsPath));
        const freezeReceiptPath = path.join(path.dirname(planAbsPath), `${planStem}.freeze-receipt.json`);
        atomicWriteJson(freezeReceiptPath, {
          commit: artifact.repo_head_sha || null,
          path: artifact.plan_path || opts.planFile,
          sha256: artifact.plan_sha256,
          verdict: isAdjudicatedPass ? 'adjudicated' : artifact.verdict,
        });
      }
    });
    // Same-node update: ONLY the families of seats whose review completed (transport ok + verdict parsed).
    // Manifest / planned families are written nowhere. Fail-open.
    stageWrite({ to: 'plan-review', families: completedReviews.map((seat) => seat.family) });
    const receiptSha = sha256(JSON.stringify(artifact));
    emitPlanStage(opts, `plan/review-gen${opts.generation}`, receiptSha, `${artifact.verdict} receipt=${receiptSha}`);
    finish(artifact, artifactExitCode(artifact));
  } catch (error) {
    // A failed run must not render as a live panel with hours remaining
    // (review 2026-08-21, MUST-FIX 2). Best-effort; SIGKILL is covered by the
    // renderer's owner-liveness probe instead.
    if (panel) panel.end(null);
    if (error instanceof CliError || error instanceof TypeError) {
      abortInFlightClaim(sessionDir, statePath, claimId, error.message);
      exitControlledError(error);
    }
    throw error;
  }
}

function fatal(error) {
  if (error instanceof CliError || error instanceof TypeError) {
    process.stderr.write(`dispatch-plan-review: ${error.message}\n`);
    process.exit(error instanceof CliError ? error.exitCode : 2);
  }
  process.stderr.write(`dispatch-plan-review: ${error.stack || error.message || String(error)}\n`);
  process.exit(2);
}

function reportFatal(promise) {
  promise.catch(fatal);
}

if (require.main === module) {
  // Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: a caller's GIT_DIR (git hook, `!` alias,
  // `rebase --exec`) would redirect the plan-provenance and repo-identity git calls below
  // to the launching repo while the review judges --repo-root. Clear the repo-selecting
  // GIT_* set before any argument or git call — main program only: a required instance
  // must not touch the importer's environment.
  // Contract and rationale: lib/git-env-sanitize.js.
  require('./lib/git-env-sanitize').gitEnvSanitize();
  try {
    main();
  } catch (error) {
    fatal(error);
  }
}

module.exports = { assertNoFinalGenerationLanguage, buildPrompt };
