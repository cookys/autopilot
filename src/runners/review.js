'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { bufferToString } = require('../lib/common');
const { createRunnerTransportEnvelope } = require('../transport/runner-envelope');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DISPATCH_REVIEW = path.join(REPO_ROOT, 'scripts', 'dispatch-review.sh');
const REVIEW_FANOUT = path.join(REPO_ROOT, 'scripts', 'lib', 'review-fanout.js');
const REVIEW_RESULT_FIELDS = [
  'runner',
  'model',
  'status',
  'verdict',
  'findings',
  'no_finding_proof',
  'raw_log',
  'error',
  'usage',
];
// Optional, non-authoritative columns. `unratified_verdict` (verdict-bytes
// preservation, v2.34.33) records a transport-destroyed but content-verified
// verdict for HUMAN adjudication only — it is never copied into `verdict` or
// `status`, and non-null is admitted only on status:no_verdict. Consumers deriving
// authority from it are rejected by the check-canonical-invariants reader guard.
// BL-0246: transport-failure detail on a no_verdict (exit_code, stage, masked stderr_tail).
// PM 01M7AHAM: a retreated seat records implementer_family and fallback {from,to,reason}.
// The rail emits every key below on the paths noted (dispatch-review.sh); they are registered in
// schemas/review-result.schema.json, and the parser list must stay in step or every reviewed
// envelope fails closed (claude_home_deny_hits was added 489214c616 / 3aad898199, 2026-12-09).
const REVIEW_RESULT_OPTIONAL_FIELDS = [
  'unratified_verdict', 'frame_closed_by', 'exit_code', 'stage', 'stderr_tail',
  'implementer_family', 'fallback',
  'diff_sha256', 'head_sha', 'read_sha',
  'findings_list',
  // claude_home_deny_hits: every reviewed/no_verdict envelope (non-Claude seats scan their logs).
  'claude_home_deny_hits',
  // probe/served_by: reviewer-seat pre-probe evidence (lib/endpoint-probe.sh).
  'probe', 'served_by',
  // served_model: the responding-model name the transport's own output carried
  // (01MAHB15Z5J0B876MW1Z67MVT2); always emitted, null when nothing named one.
  'served_model',
  // role_kit / role_kit_skipped: --role-kit record (lib/role-kit.sh); the skipped value is a string.
  'role_kit', 'role_kit_skipped',
  // resolved_runner/endpoint: --runner local carries the mapped pair.
  'resolved_runner', 'endpoint',
];
// pace_choice is NOT here: the review rail never emits it in its result JSON (only in its
// runs-dir manifest, via _rk_ident), so admitting it would widen the contract beyond the product.
const REVIEW_STATUSES = ['reviewed', 'no_verdict', 'precondition_failed'];
const REVIEW_VERDICTS = ['SHIP-AS-IS', 'FIX-THEN-SHIP', null];
const NO_FINDING_TAUTOLOGIES = new Set([
  '',
  'none',
  'no finding',
  'no findings',
  'no must-fix',
  'no must-fix remains',
  'n/a',
  'na',
  'checked',
  'all passed',
  'looks good',
  'diff',
  'tests',
  'spec',
  'code',
  'acceptance criteria',
  'requirements satisfied',
]);

function normalizeNoFindingProofField(part) {
  return String(part).toLowerCase().replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '');
}

// Classifier: 'ok' | 'shape' | 'tautology'. Keep the export name; callers that
// need a boolean use `=== 'ok'`. Grammar matches the bash battery (v2.36.57).
function isValidNoFindingProof(value) {
  if (typeof value !== 'string') return 'shape';
  const match = /^checked=(.+)[\s;,.]+evidence=(.+)[\s;,.]+conclusion=(.+)$/u.exec(value);
  if (!match) return 'shape';
  const normalized = match.slice(1).map(normalizeNoFindingProofField);
  if (normalized.some((part) => part.length === 0)) return 'shape';
  if (normalized.some((part) => NO_FINDING_TAUTOLOGIES.has(part))) return 'tautology';
  return 'ok';
}

const NO_FINDING_PROOF_SHAPE_ERROR =
  'review output JSON no_finding_proof must contain the ordered checked, evidence, and conclusion fields separated by space, \';\', \',\' or \'.\'';
const NO_FINDING_PROOF_TAUTOLOGY_ERROR =
  'review output JSON no_finding_proof contains a tautological checked, evidence, or conclusion value';

function validateUsage(value) {
  if (value === null) return;
  const fields = [
    'total_tokens',
    'input_tokens',
    'output_tokens',
    'cache_read_tokens',
    'source',
  ];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('review output JSON field usage must be null or an object');
  }
  const keys = Object.keys(value).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...fields].sort())) {
    throw new Error('review output JSON field usage has invalid closed shape');
  }
  for (const field of fields.slice(0, 4)) {
    if (value[field] !== null
        && (!Number.isSafeInteger(value[field]) || value[field] < 0)) {
      throw new Error(`review output JSON field usage.${field} must be null or a nonnegative safe integer`);
    }
  }
  if (typeof value.source !== 'string' || value.source.length === 0) {
    throw new Error('review output JSON field usage.source must be a non-empty string');
  }
}

function validateReviewResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('review output JSON is not an object');
  }
  for (const field of REVIEW_RESULT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) {
      throw new Error(`review output JSON missing field: ${field}`);
    }
  }
  for (const field of Object.keys(value)) {
    if (!REVIEW_RESULT_FIELDS.includes(field) && !REVIEW_RESULT_OPTIONAL_FIELDS.includes(field)) {
      throw new Error(`review output JSON has unknown field: ${field}`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'exit_code')
      && !Number.isSafeInteger(value.exit_code)) {
    throw new Error('review output JSON exit_code must be an integer');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'stage')
      && !['cleanroom', 'runner'].includes(value.stage)) {
    throw new Error('review output JSON stage must be cleanroom or runner');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'stderr_tail')
      && typeof value.stderr_tail !== 'string') {
    throw new Error('review output JSON stderr_tail must be a string');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'implementer_family')
      && (typeof value.implementer_family !== 'string' || value.implementer_family.length === 0)) {
    throw new Error('review output JSON implementer_family must be a non-empty string');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'fallback')) {
    const fb = value.fallback;
    const ok = fb && typeof fb === 'object' && !Array.isArray(fb)
      && JSON.stringify(Object.keys(fb).sort()) === JSON.stringify(['from', 'reason', 'to'])
      && ['from', 'to', 'reason'].every((k) => typeof fb[k] === 'string');
    if (!ok) {
      throw new Error('review output JSON fallback must be an object {from, to, reason} of strings');
    }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'frame_closed_by')) {
    if (!['end-marker', 'begin-marker'].includes(value.frame_closed_by)) {
      throw new Error('review output JSON frame_closed_by must be end-marker or begin-marker');
    }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'diff_sha256')) {
    if (typeof value.diff_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.diff_sha256)) {
      throw new Error('review output JSON diff_sha256 must be 64 lowercase hex');
    }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'head_sha')) {
    if (typeof value.head_sha !== 'string' || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value.head_sha)) {
      throw new Error('review output JSON head_sha must be 40 or 64 lowercase hex');
    }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'read_sha')) {
    if (typeof value.read_sha !== 'string' || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value.read_sha)) {
      throw new Error('review output JSON read_sha must be 40 or 64 lowercase hex');
    }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'served_model')
      && value.served_model !== null && typeof value.served_model !== 'string') {
    throw new Error('review output JSON served_model must be a string or null');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'unratified_verdict')) {
    if (value.unratified_verdict !== null
      && !['SHIP-AS-IS', 'FIX-THEN-SHIP'].includes(value.unratified_verdict)) {
      throw new Error('review output JSON unratified_verdict must be SHIP-AS-IS, FIX-THEN-SHIP, or null');
    }
    if (value.unratified_verdict !== null && value.status !== 'no_verdict') {
      throw new Error('review output JSON unratified_verdict must be null unless status is no_verdict');
    }
  }
  if (typeof value.runner !== 'string' || value.runner.length === 0) {
    throw new Error('review output JSON field runner must be a non-empty string');
  }
  if (typeof value.model !== 'string' || value.model.length === 0) {
    throw new Error('review output JSON field model must be a non-empty string');
  }
  if (!REVIEW_STATUSES.includes(value.status)) {
    throw new Error(`review output JSON status must be one of: ${REVIEW_STATUSES.join(', ')}`);
  }
  if (!REVIEW_VERDICTS.includes(value.verdict)) {
    throw new Error('review output JSON verdict must be one of: SHIP-AS-IS, FIX-THEN-SHIP, null');
  }
  if (typeof value.findings !== 'string') {
    throw new Error('review output JSON field findings must be a string');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'findings_list')) {
    if (!Array.isArray(value.findings_list)
      || value.findings_list.some((item) => typeof item !== 'string')) {
      throw new Error('review output JSON findings_list must be an array of strings');
    }
  }
  if (value.no_finding_proof !== null
    && (typeof value.no_finding_proof !== 'string' || value.no_finding_proof.length === 0)) {
    throw new Error('review output JSON field no_finding_proof must be null or non-empty string');
  }
  if (value.verdict === 'SHIP-AS-IS' && value.no_finding_proof === null) {
    throw new Error('review output JSON SHIP-AS-IS requires no_finding_proof');
  }
  if (value.verdict === 'SHIP-AS-IS') {
    const proofClass = isValidNoFindingProof(value.no_finding_proof);
    if (proofClass === 'shape') {
      throw new Error(NO_FINDING_PROOF_SHAPE_ERROR);
    }
    if (proofClass === 'tautology') {
      throw new Error(NO_FINDING_PROOF_TAUTOLOGY_ERROR);
    }
  }
  if (value.verdict !== 'SHIP-AS-IS' && value.no_finding_proof !== null) {
    throw new Error('review output JSON no_finding_proof must be null unless verdict is SHIP-AS-IS');
  }
  if (value.raw_log !== null && (typeof value.raw_log !== 'string' || value.raw_log.length === 0)) {
    throw new Error('review output JSON field raw_log must be null or non-empty string');
  }
  if (value.error !== null && (typeof value.error !== 'string' || value.error.length === 0)) {
    throw new Error('review output JSON field error must be null or non-empty string');
  }
  validateUsage(value.usage);
  return value;
}

function parseReviewOutput(stdout) {
  const text = bufferToString(stdout);
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      return validateReviewResult(JSON.parse(trimmed));
    } catch (_err) {
      // Fall through to line-oriented parsing; stdout may include non-JSON preface text.
    }
  }

  let lastParseError = null;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      return validateReviewResult(JSON.parse(line));
    } catch (error) {
      lastParseError = error;
    }
  }

  if (lastParseError) {
    throw lastParseError;
  }
  throw new Error('no JSON object found in review stdout');
}

function timeoutSecondsFromArgs(args) {
  if (!Array.isArray(args)) return null;
  const index = args.indexOf('--timeout');
  if (index < 0 || typeof args[index + 1] !== 'string') return null;
  const match = /^([0-9]+)s$/.exec(args[index + 1]);
  if (!match) return null;
  return Number(match[1]);
}

function buildPacketOnce(identity = {}) {
  const { buildReviewPacket, defaultDenyList } = require('./review-packet');
  const packetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-review-shared-'));
  fs.chmodSync(packetRoot, 0o700);
  const packetDir = path.join(packetRoot, 'packet');
  const denyExtra = identity.denyExtra === undefined ? [] : identity.denyExtra;
  try {
    const built = buildReviewPacket({
      repo: identity.repo,
      baseSha: identity.baseSha,
      candidateSha: identity.candidateSha,
      diffFile: identity.diffFile,
      specFile: identity.specFile === undefined ? null : identity.specFile,
      outDir: packetDir,
      denyList: [...defaultDenyList(identity.repo), ...denyExtra],
      ...(identity.incremental ? { incremental: identity.incremental } : {}),
    });
    const manifest = JSON.parse(fs.readFileSync(built.manifest_path, 'utf8'));
    return {
      packet_dir: packetDir,
      packet_hash: built.packet_hash,
      manifest,
      entries_count: built.entries_count,
      denied_paths: built.denied_paths,
      dispose() {
        fs.rmSync(packetRoot, { recursive: true, force: true });
      },
    };
  } catch (error) {
    fs.rmSync(packetRoot, { recursive: true, force: true });
    throw error;
  }
}

function materializeSharedIntoSeat(sharedPacket, packetDir) {
  const { materializePacket } = require('./review-packet');
  const derived = materializePacket(sharedPacket.packet_dir, packetDir);
  if (derived !== sharedPacket.packet_hash) {
    const error = new Error('packet materialisation hash mismatch');
    error.phase = 'precondition_failed';
    throw error;
  }
  return {
    dir: packetDir,
    packet_hash: sharedPacket.packet_hash,
    entries_count: sharedPacket.entries_count !== undefined
      ? sharedPacket.entries_count
      : (sharedPacket.manifest && Array.isArray(sharedPacket.manifest.entries)
        ? sharedPacket.manifest.entries.length
        : undefined),
    denied_paths: sharedPacket.denied_paths || [],
    manifest_path: path.join(packetDir, 'MANIFEST.json'),
  };
}

function prepareReviewLaunch(args, options = {}) {
  const scriptPath = options.scriptPath || DISPATCH_REVIEW;
  if (!fs.existsSync(scriptPath)) {
    return {
      error: new Error(`dispatch-review.sh not found: ${scriptPath}`),
      status: null,
      signal: null,
      packet: null,
      skipLaunch: true,
    };
  }
  let launchArgs = args;
  let launchCwd = options.cwd || REPO_ROOT;
  let blindCwd = null;
  let autopilotPacket = null;
  const launchEnv = { ...(options.env || process.env) };
  delete launchEnv.AUTOPILOT_REVIEW_PACKET_DIR;
  delete launchEnv.AUTOPILOT_REVIEW_PACKET_HASH;
  // Advisory only: the CLI version intake probed for this runner, so the blind kimi/agy rail can
  // warn when the dispatch-time version differs. Never inherited from the ambient env.
  delete launchEnv.AUTOPILOT_CLEANROOM_EXPECTED_VERSION;
  try {
    if (options.blindDiscovery === true) {
      blindCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-review-blind-'));
      fs.chmodSync(blindCwd, 0o700);
      launchArgs = [...args];
      // Packet identity: pass a full lowercase commit id through as --head-sha. A ref name
      // is not echoed. A caller-supplied --head-sha wins. launchArgs is a copy of args.
      if (options.packet && typeof options.packet === 'object' && !Array.isArray(options.packet)) {
        const candidateSha = options.packet.candidateSha;
        if (typeof candidateSha === 'string'
            && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(candidateSha)
            && !launchArgs.includes('--head-sha')) {
          launchArgs.push('--head-sha', candidateSha);
        }
      }
      if (options.sharedPacket && typeof options.sharedPacket === 'object') {
        const diffIndex = launchArgs.indexOf('--diff-file');
        const specIndex = launchArgs.indexOf('--spec-file');
        const packetDir = path.join(blindCwd, 'packet');
        autopilotPacket = materializeSharedIntoSeat(options.sharedPacket, packetDir);
        if (diffIndex >= 0) {
          launchArgs[diffIndex + 1] = path.join(packetDir, 'diff.patch');
        }
        if (specIndex >= 0) {
          launchArgs[specIndex + 1] = path.join(packetDir, 'spec.md');
        }
        launchEnv.AUTOPILOT_REVIEW_PACKET_DIR = packetDir;
        launchEnv.AUTOPILOT_REVIEW_PACKET_HASH = options.sharedPacket.packet_hash;
      } else if (options.packet && typeof options.packet === 'object') {
        const diffIndex = launchArgs.indexOf('--diff-file');
        const specIndex = launchArgs.indexOf('--spec-file');
        const diffFile = diffIndex >= 0 && typeof launchArgs[diffIndex + 1] === 'string'
          ? launchArgs[diffIndex + 1]
          : undefined;
        const specFile = specIndex >= 0 && typeof launchArgs[specIndex + 1] === 'string'
          ? launchArgs[specIndex + 1]
          : undefined;
        const packetDir = path.join(blindCwd, 'packet');
        const denyExtra = options.packet.denyExtra === undefined ? [] : options.packet.denyExtra;
        // A malformed packet option is a named refusal, not a TypeError from deep in the builder.
        if (Array.isArray(options.packet)
            || ['repo', 'baseSha', 'candidateSha'].some((k) => typeof options.packet[k] !== 'string'
              || options.packet[k].length === 0)
            || (options.packet.incremental !== undefined && options.packet.incremental !== null
              && (typeof options.packet.incremental !== 'object' || Array.isArray(options.packet.incremental)))) {
          throw new Error('review packet option malformed: repo, baseSha and candidateSha must be non-empty strings'); // guard:packet_option
        }
        const once = buildPacketOnce({
          repo: options.packet.repo,
          baseSha: options.packet.baseSha,
          candidateSha: options.packet.candidateSha,
          diffFile,
          specFile: specFile === undefined ? null : specFile,
          denyExtra,
          ...(options.packet.incremental ? { incremental: options.packet.incremental } : {}),
        });
        try {
          autopilotPacket = materializeSharedIntoSeat(once, packetDir);
        } finally {
          once.dispose();
        }
        if (diffIndex >= 0) {
          launchArgs[diffIndex + 1] = path.join(packetDir, 'diff.patch');
        }
        if (specIndex >= 0) {
          launchArgs[specIndex + 1] = path.join(packetDir, 'spec.md');
        }
        launchEnv.AUTOPILOT_REVIEW_PACKET_DIR = packetDir;
        launchEnv.AUTOPILOT_REVIEW_PACKET_HASH = autopilotPacket.packet_hash;
      } else {
        for (const flag of ['--diff-file', '--spec-file']) {
          const index = launchArgs.indexOf(flag);
          if (index < 0 || typeof launchArgs[index + 1] !== 'string') continue;
          const source = launchArgs[index + 1];
          const target = path.join(blindCwd, flag.slice(2, -5).replace(/-/g, '.') + '.input');
          fs.copyFileSync(source, target);
          fs.chmodSync(target, 0o600);
          launchArgs[index + 1] = target;
        }
      }
      launchCwd = blindCwd;
      launchEnv.AUTOPILOT_BLIND_DISCOVERY = '1';
      const runnerIndex = launchArgs.indexOf('--runner');
      const expectedVersions = options.cleanroomExpectedVersions;
      if (runnerIndex >= 0 && expectedVersions && typeof expectedVersions === 'object') {
        const expected = expectedVersions[launchArgs[runnerIndex + 1]];
        if (typeof expected === 'string' && expected !== '') {
          launchEnv.AUTOPILOT_CLEANROOM_EXPECTED_VERSION = expected;
        }
      }
    }
    return {
      scriptPath,
      launchArgs,
      launchCwd,
      launchEnv,
      blindCwd,
      autopilotPacket,
      stdio: options.stdio || 'inherit',
      timeoutSeconds: timeoutSecondsFromArgs(launchArgs),
      skipLaunch: false,
    };
  } catch (error) {
    if (blindCwd) fs.rmSync(blindCwd, { recursive: true, force: true });
    return {
      error,
      status: null,
      signal: null,
      skipLaunch: true,
      phase: error && error.phase ? error.phase : undefined,
      reason: error && error.message ? error.message : String(error),
    };
  }
}

function finishReviewLaunch(prepared, raw) {
  try {
    if (prepared && prepared.skipLaunch) {
      return {
        error: prepared.error || null,
        status: prepared.status === undefined ? null : prepared.status,
        signal: prepared.signal === undefined ? null : prepared.signal,
        packet: prepared.packet || null,
        skipLaunch: true,
        phase: prepared.phase,
        reason: prepared.reason,
      };
    }
    const error = raw && raw.error
      ? (raw.error instanceof Error ? raw.error : new Error(String(raw.error)))
      : null;
    const child = {
      error,
      status: raw && raw.status !== undefined ? raw.status : null,
      signal: raw && raw.signal !== undefined ? raw.signal : null,
      stdout: raw && raw.stdout !== undefined ? raw.stdout : '',
      stderr: raw && raw.stderr !== undefined ? raw.stderr : '',
      autopilotLaunchCwd: prepared.launchCwd,
      autopilotPacket: prepared.autopilotPacket,
    };
    if (prepared.stdio === 'inherit') {
      if (child.stdout) process.stdout.write(child.stdout);
      if (child.stderr) process.stderr.write(child.stderr);
    }
    return child;
  } finally {
    if (prepared && prepared.blindCwd) {
      fs.rmSync(prepared.blindCwd, { recursive: true, force: true });
    }
  }
}

function dispatchReviewBatch(optionsList, batchOpts = {}) {
  const list = Array.isArray(optionsList) ? optionsList : [];
  const sharedPacket = batchOpts && batchOpts.sharedPacket;
  const preparedList = list.map((item) => {
    const args = item.args || item.argv || [];
    const options = { ...item };
    delete options.args;
    delete options.argv;
    if (sharedPacket && options.sharedPacket === undefined) {
      options.sharedPacket = sharedPacket;
    }
    return prepareReviewLaunch(args, options);
  });
  const jobs = preparedList.map((prepared, index) => {
    if (prepared.skipLaunch) {
      return {
        id: String(index),
        argv: ['/bin/true'],
        cwd: process.cwd(),
        env: process.env,
        stdin_file: null,
        timeout_seconds: 1,
        skip: true,
      };
    }
    return {
      id: String(index),
      argv: [prepared.scriptPath, ...prepared.launchArgs],
      cwd: prepared.launchCwd,
      env: prepared.launchEnv,
      stdin_file: null,
        timeout_seconds: Number.isSafeInteger(prepared.timeoutSeconds) ? prepared.timeoutSeconds : null,
    };
  });
  const launchable = jobs.filter((job) => job.skip !== true);
  let rows = preparedList.map((prepared, index) => (
    prepared.skipLaunch
      ? {
        id: String(index),
        status: prepared.status === undefined ? null : prepared.status,
        signal: prepared.signal === undefined ? null : prepared.signal,
        error: prepared.error ? prepared.error.message : null,
        stdout: '',
        stderr: '',
      }
      : null
  ));
  if (launchable.length > 0) {
    const child = spawnSync(process.execPath, [REVIEW_FANOUT], {
      input: JSON.stringify({ jobs: launchable }),
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      shell: false,
    });
    let parsed = [];
    try {
      parsed = JSON.parse(String(child.stdout || '').trim() || '[]');
    } catch (_error) {
      parsed = launchable.map((job) => ({
        id: job.id,
        status: null,
        signal: null,
        error: 'review-fanout produced no JSON array',
        stdout: child.stdout || '',
        stderr: child.stderr || '',
      }));
    }
    if (!Array.isArray(parsed)) parsed = [];
    const byId = new Map(parsed.map((row) => [String(row.id), row]));
    for (const job of launchable) {
      rows[Number(job.id)] = byId.get(String(job.id)) || {
        id: job.id,
        status: null,
        signal: null,
        error: 'review-fanout missing job row',
        stdout: '',
        stderr: '',
      };
    }
  }
  return preparedList.map((prepared, index) => finishReviewLaunch(prepared, rows[index] || {
    status: null,
    signal: null,
    error: 'review-fanout missing job row',
    stdout: '',
    stderr: '',
  }));
}

function dispatchReview(args, options = {}) {
  return dispatchReviewBatch([{ args, ...options }])[0];
}

function interpretReviewChild(args, options, child) {
  const stdout = bufferToString(child.stdout);
  const stderr = bufferToString(child.stderr);
  const argValue = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 && typeof args[index + 1] === 'string' ? args[index + 1] : null;
  };
  const transportEnvelope = createRunnerTransportEnvelope({
    runner: argValue('--runner') || 'unknown',
    model: argValue('--model') || 'unknown',
    operation: 'review',
    argv: args,
    cwd: child.autopilotLaunchCwd || options.cwd || REPO_ROOT,
    child: { ...child, stdout, stderr },
    outcomeHints: options.transportOutcomeHints,
    privateRawReference: options.privateRawReference,
  });

  if (child.error) {
    return {
      error: child.error,
      status: child.status,
      signal: child.signal,
      stdout,
      stderr,
      result: null,
      parseError: null,
      transportEnvelope,
      packet: null,
      skipLaunch: child.skipLaunch === true,
      phase: child.phase,
      reason: child.reason,
    };
  }

  try {
    const built = child.autopilotPacket;
    return {
      error: child.error || null,
      status: child.status,
      signal: child.signal,
      stdout,
      stderr,
      result: parseReviewOutput(stdout),
      parseError: null,
      transportEnvelope,
      packet: built
        ? {
          packet_hash: built.packet_hash,
          entries_count: built.entries_count,
          denied_paths: built.denied_paths,
        }
        : null,
    };
  } catch (error) {
    const payload = {
      error: child.error || null,
      status: child.status,
      signal: child.signal,
      stdout,
      stderr,
      result: null,
      parseError: error,
      transportEnvelope,
      packet: null,
    };
    try {
      const parsed = JSON.parse(stdout.trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && typeof parsed.raw_log === 'string' && parsed.raw_log.length > 0) {
        payload.salvaged = {
          runner: argValue('--runner'),
          model: argValue('--model'),
          raw_log: parsed.raw_log,
        };
      }
    } catch (_salvageError) {
      // Malformed JSON or a non-object: no salvaged key.
    }
    return payload;
  }
}

function dispatchReviewJson(args, options = {}) {
  const child = dispatchReview(args, {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return interpretReviewChild(args, options, child);
}

function dispatchReviewJsonBatch(optionsList, batchOpts = {}) {
  const list = (Array.isArray(optionsList) ? optionsList : []).map((item) => ({
    ...item,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const children = dispatchReviewBatch(list, batchOpts);
  return children.map((child, index) => {
    const item = list[index] || {};
    const args = item.args || item.argv || [];
    return interpretReviewChild(args, item, child);
  });
}

module.exports = {
  dispatchReview,
  dispatchReviewBatch,
  dispatchReviewJson,
  dispatchReviewJsonBatch,
  prepareReviewLaunch,
  finishReviewLaunch,
  buildPacketOnce,
  parseReviewOutput,
  isValidNoFindingProof,
  DISPATCH_REVIEW,
  REVIEW_FANOUT,
};
