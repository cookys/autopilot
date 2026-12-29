'use strict';

const {
  resolveReviewLoopJson,
} = require('../engine/resolve-review-loop');
const {
  collectProviderReadinessBundle,
} = require('./status');
const {
  createQualificationProvider,
} = require('./qualification-provider');
const {
  canonicalDigest,
  consumeProviderReadinessBeforeSpend,
} = require('./receipt');

const POLICY_ENTRY_KEYS = new Set(['claim_id', 'tuple']);
const POLICY_TUPLE_KEYS = new Set([
  'runner',
  'model',
  'role',
  'effort',
  'endpoint',
  'family',
]);
const PROVIDER_TUPLE_KEYS = ['role', 'runner', 'model', 'effort', 'endpoint'];
const CODE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ENDPOINT_RE = /^[A-Za-z0-9_]{1,128}$/;
const CLAIM_RE = /^cap-v1-[0-9a-f]{64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SORT_EQUAL = 0;

class StrictL5ProviderBootstrapError extends Error {
  constructor(code, message, diagnostics) {
    super(message);
    this.name = 'StrictL5ProviderBootstrapError';
    this.code = code;
    if (diagnostics !== undefined) this.diagnostics = diagnostics;
  }
}

function fail(code, message, diagnostics) {
  throw new StrictL5ProviderBootstrapError(code, message, diagnostics);
}

// BL-0446: model names are compared case-insensitively at match/lookup entries
// (noncq-pools.json spells `glm-5.3`, the frozen policy spells `GLM-5.3`).
// Only the comparison key lowercases `model`; the tuple itself keeps the
// caller's spelling for display and for what is sent to the engine.
function tupleMatchKey(tuple) {
  return canonicalDigest({ ...tuple, model: String(tuple.model).toLowerCase() });
}

function safeCode(value) {
  return typeof value === 'string' && CODE_RE.test(value) ? value : null;
}

/** Sanitized per-seat view of the receipt the consumer already decided on.
 * Only bounded-code fields; never endpoints, keys, or raw transport output. */
function providerReadinessDiagnostics(receipt) {
  const seats = receipt && Array.isArray(receipt.seats) ? receipt.seats : [];
  return seats.map((seat) => {
    const tuple = seat && seat.decision && seat.decision.tuple
      ? seat.decision.tuple : {};
    return {
      seat_id: safeCode(seat && seat.seat_id),
      role: safeCode(tuple.role),
      runner: safeCode(tuple.runner),
      model: safeCode(tuple.model),
      required: !!(seat && seat.required),
      status: safeCode(seat && seat.status),
      reasons: (seat && Array.isArray(seat.failing_axes) ? seat.failing_axes : [])
        .map((axis) => ({
          axis: safeCode(axis.axis),
          status: safeCode(axis.status),
          reason: safeCode(axis.reason),
        })),
    };
  });
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys, label) {
  if (!isRecord(value)
      || Object.keys(value).length !== keys.size
      || Object.keys(value).some((key) => !keys.has(key))) {
    fail('strict_l5_provider_policy_invalid', `${label} must have the exact required fields`);
  }
}

function boundedCode(value, label) {
  if (typeof value !== 'string' || !CODE_RE.test(value)) {
    fail('strict_l5_provider_tuple_unresolved', `${label} must be an exact bounded value`);
  }
  return value;
}

function boundedModel(value, label) {
  if (typeof value !== 'string'
      || value.trim().length === 0
      || value !== value.trim()
      || value.length > 256
      || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('strict_l5_provider_tuple_unresolved', `${label} must be an exact bounded model`);
  }
  return value;
}

function endpoint(value, label) {
  if (value === null) return null;
  if (typeof value !== 'string' || !ENDPOINT_RE.test(value)) {
    fail('strict_l5_provider_tuple_unresolved', `${label} must be canonical null or a named endpoint`);
  }
  return value;
}

function canonicalEndpoint(value, label) {
  if (value === '' || value === null) return null;
  if (value === undefined) {
    fail('strict_l5_provider_tuple_unresolved', `${label} is unresolved`);
  }
  return endpoint(value, label);
}

function normalizeStrictTuple(value, label = 'strict /l5 provider tuple') {
  exactKeys(value, POLICY_TUPLE_KEYS, label);
  return {
    runner: boundedCode(value.runner, `${label}.runner`),
    model: boundedModel(value.model, `${label}.model`),
    role: boundedCode(value.role, `${label}.role`),
    effort: boundedCode(value.effort, `${label}.effort`),
    endpoint: endpoint(value.endpoint, `${label}.endpoint`),
    family: boundedCode(value.family, `${label}.family`),
  };
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}

const STRICT_L5_CLAIM_IDS = deepFreeze([
  'cap-v1-a54d6bfbf98c01d574b9796d505102ec5138b0c602b507ae0a3162b8d9589228',
  'cap-v1-d9f54c6ab76ce759952fc002e27db01793ec0879c5e3c44f74ac677a295ff9c0',
  'cap-v1-a9955fa33587fac9f0d66a05a5649d29503ad076588e1f49d8fa179c28a52374',
  'cap-v1-130fe8efc090d4cde6b2231a6476e7151fcd09a75468c901f0ffa94d599a7049',
  'cap-v1-aeb419cbb9f6048442a98c79d8cd37dfea7d9a0156af77d85d6bd4138a9cf650',
  'cap-v1-73c31ce5465da5cf36d16c0c975af9dc32f9d77734dd22923b77f2d4789021c4',
]);

const STRICT_L5_PROVIDER_POLICY = deepFreeze([
  {
    claim_id: STRICT_L5_CLAIM_IDS[0],
    tuple: {
      runner: 'cc-shim',
      model: 'GLM-5.3',
      role: 'verification_author',
      effort: 'high',
      endpoint: 'glm',
      family: 'zhipu',
    },
  },
  {
    claim_id: STRICT_L5_CLAIM_IDS[1],
    tuple: {
      runner: 'cc-shim',
      model: 'GLM-5.3',
      role: 'qc',
      effort: 'high',
      endpoint: 'glm',
      family: 'zhipu',
    },
  },
  {
    claim_id: STRICT_L5_CLAIM_IDS[2],
    tuple: {
      runner: 'codex',
      model: 'gpt-6.1-sol',
      role: 'qc',
      effort: 'max',
      endpoint: null,
      family: 'openai',
    },
  },
  {
    claim_id: STRICT_L5_CLAIM_IDS[3],
    tuple: {
      runner: 'grok',
      model: 'grok-4.7',
      role: 'implementer',
      effort: 'high',
      endpoint: null,
      family: 'xai',
    },
  },
  {
    claim_id: STRICT_L5_CLAIM_IDS[4],
    tuple: {
      runner: 'cc-shim',
      model: 'MiniMax-M3',
      role: 'qc',
      effort: 'high',
      endpoint: 'minimax',
      family: 'minimax',
    },
  },
  {
    claim_id: STRICT_L5_CLAIM_IDS[5],
    tuple: {
      runner: 'cc-shim',
      model: 'MiniMax-M3',
      role: 'reviewer',
      effort: 'high',
      endpoint: 'minimax',
      family: 'minimax',
    },
  },
]);

const STRICT_L5_PROVIDER_POLICY_DIGEST = canonicalDigest(STRICT_L5_PROVIDER_POLICY);
const authorityState = new WeakMap();

function normalizePolicyCandidate(value) {
  if (!Array.isArray(value) || value.length !== STRICT_L5_CLAIM_IDS.length) {
    fail(
      'strict_l5_provider_claim_set_drift',
      'strict /l5 provider policy must contain the complete D4 claim set',
    );
  }
  const seenClaims = new Set();
  const seenTuples = new Set();
  return value.map((entry, index) => {
    exactKeys(entry, POLICY_ENTRY_KEYS, `strict /l5 provider policy entry ${index}`);
    if (typeof entry.claim_id !== 'string' || !CLAIM_RE.test(entry.claim_id)) {
      fail('strict_l5_provider_claim_substitution', 'strict /l5 claim ID is invalid');
    }
    if (entry.claim_id !== STRICT_L5_CLAIM_IDS[index]) {
      fail(
        'strict_l5_provider_claim_substitution',
        'strict /l5 claim IDs do not match the canonical D4 order',
      );
    }
    if (seenClaims.has(entry.claim_id)) {
      fail('strict_l5_provider_claim_duplicate', 'strict /l5 claim IDs contain a duplicate');
    }
    seenClaims.add(entry.claim_id);
    const tuple = normalizeStrictTuple(entry.tuple, `strict /l5 provider policy entry ${index}.tuple`);
    const tupleKey = canonicalDigest(tuple);
    if (seenTuples.has(tupleKey)) {
      fail('strict_l5_provider_tuple_duplicate', 'strict /l5 policy contains a duplicate tuple');
    }
    seenTuples.add(tupleKey);
    return { claim_id: entry.claim_id, tuple };
  });
}

function validateStrictL5ProviderPolicy(
  candidate = STRICT_L5_PROVIDER_POLICY,
  suppliedDigest = STRICT_L5_PROVIDER_POLICY_DIGEST,
) {
  if (typeof suppliedDigest !== 'string' || !SHA256_RE.test(suppliedDigest)) {
    fail('strict_l5_provider_policy_digest_drift', 'strict /l5 policy digest is invalid');
  }
  const normalized = normalizePolicyCandidate(candidate);
  const computed = canonicalDigest(normalized);
  if (computed !== STRICT_L5_PROVIDER_POLICY_DIGEST
      || suppliedDigest !== STRICT_L5_PROVIDER_POLICY_DIGEST
      || computed !== suppliedDigest) {
    fail('strict_l5_provider_policy_digest_drift', 'strict /l5 provider policy digest drifted');
  }
  return normalized;
}

function tupleSort(left, right) {
  for (const field of ['role', 'runner', 'model', 'effort', 'endpoint', 'family']) {
    const a = left.tuple[field] === null ? '' : left.tuple[field];
    const b = right.tuple[field] === null ? '' : right.tuple[field];
    const compared = a.localeCompare(b);
    if (compared !== 0) return compared;
  }
  return SORT_EQUAL;
}

function resolvedTuple(role, runner, model, effort, rawEndpoint, family, label) {
  return normalizeStrictTuple({
    runner,
    model,
    role,
    effort,
    endpoint: canonicalEndpoint(rawEndpoint, `${label}.endpoint`),
    family,
  }, label);
}

// Per-level roster profile (v2.36.8, project/plans/_archive/2026/09/2026-09-07-l4-host-provider-readiness-bootstrap.md
// P1). l5/l6 keep the frozen D4 shape: the verification-author seat and a complete QC panel are
// REQUIRED (`strict_l5_provider_roster_incomplete` otherwise). l4 is implementer + reviewer (plus
// the configured fallback ladder); the VA seat and the QC panel are OPTIONAL — included only when
// present and complete, skipped otherwise. This is a roster-shape rule, not a coverage gate:
// canonical-policy coverage stays advisory at every level (Board 2026-08-16).
const STRICT_LEVELS = Object.freeze(['l4', 'l5', 'l6']);
const LEVEL_ROSTER_PROFILE = deepFreeze({
  l4: { verification_author: 'optional', qc_panel: 'optional' },
  l5: { verification_author: 'required', qc_panel: 'required' },
  l6: { verification_author: 'required', qc_panel: 'required' },
});

// Review-only admission (`engine review-candidate`, BL-0090 P3) asks only for the seats the
// review uses: the reviewer, its fallbacks and a complete QC panel (Q2 ruling B: every level).
// The implementer and verification-author seats are neither required nor probed, so an exhausted
// implementer provider cannot block a review that never spawns one. Level-independent; the
// implement-review profiles above are unchanged.
const REVIEW_ONLY_ROSTER_PROFILE = deepFreeze({
  implementer: 'omitted',
  verification_author: 'omitted',
  qc_panel: 'required',
});

function rosterProfileFor(level, reviewOnly = false) {
  if (reviewOnly === true) {
    if (!STRICT_LEVELS.includes(level)) {
      fail(
        'strict_l5_provider_bootstrap_invalid',
        'strict /l4|l5|l6 bootstrap accepts only a host cwd and level (l4, l5 or l6)',
      );
    }
    return REVIEW_ONLY_ROSTER_PROFILE;
  }
  const profile = LEVEL_ROSTER_PROFILE[level];
  if (!profile) {
    fail(
      'strict_l5_provider_bootstrap_invalid',
      'strict /l4|l5|l6 bootstrap accepts only a host cwd and level (l4, l5 or l6)',
    );
  }
  return profile;
}

function qcPanelResolved(resolved) {
  return resolved.qc_panel_seats_complete === true
    && Array.isArray(resolved.qc_panel_seats)
    && resolved.qc_panel_seats.length > 0;
}

// The readiness collector (`buildSelectedRoster`) projects every configured seat, including
// unresolved QC names, so a profile that SKIPS an optional seat must hand the collector a roster
// without it — otherwise the live roster drifts from the derived invocation policy. Required
// seats are never touched here; l5/l6 pass through byte-identical.
function projectRosterForLevel(resolved, level, reviewOnly = false) {
  const profile = rosterProfileFor(level, reviewOnly);
  const omitted = [];
  let projected = resolved;
  if (profile.implementer === 'omitted') {
    omitted.push('implementer');
    projected = { ...projected, implementer_present: false };
  }
  if (profile.verification_author === 'omitted') {
    omitted.push('verification_author');
    projected = { ...projected, verification_author_present: false };
  }
  if (profile.verification_author === 'optional' && resolved.verification_author_present !== true) {
    omitted.push('verification_author');
    projected = { ...projected, verification_author_present: false };
  }
  if (profile.qc_panel === 'optional' && !qcPanelResolved(resolved)) {
    omitted.push('qc_panel');
    projected = {
      ...projected,
      qc_panel: [],
      qc_panel_seats: [],
      qc_panel_seats_complete: false,
    };
  }
  return { roster: projected, omitted_seats: omitted };
}

function deriveStrictL5InvocationPolicy(resolved, level = 'l5', options = {}) {
  const reviewOnly = isRecord(options) && options.reviewOnly === true;
  const profile = rosterProfileFor(level, reviewOnly);
  if (!isRecord(resolved)) {
    fail('strict_l5_provider_roster_unavailable', 'strict /l5 review roster is unavailable');
  }
  const seats = [];
  if (profile.implementer !== 'omitted') {
    seats.push({
      seat_id: 'implementer',
      tuple: resolvedTuple(
        'implementer',
        resolved.implementer_runner,
        resolved.implementer_engine,
        resolved.implementer_effort,
        resolved.implementer_endpoint,
        resolved.implementer_family,
        'strict /l5 implementer tuple',
      ),
    });
  }
  seats.push(
    {
      seat_id: 'reviewer',
      tuple: resolvedTuple(
        'reviewer',
        resolved.reviewer_runner,
        resolved.reviewer_engine,
        resolved.reviewer_effort,
        resolved.reviewer_endpoint,
        resolved.reviewer_family,
        'strict /l5 reviewer tuple',
      ),
    },
  );
  if (profile.verification_author === 'omitted') {
    // review-only: the seat is neither required nor probed, even when configured
  } else if (resolved.verification_author_present !== true) {
    if (profile.verification_author === 'required') {
      fail(
        'strict_l5_provider_roster_incomplete',
        'strict /l5 requires the verification-author seat: set verification_author_present: true and verification_author_engine/runner/effort/endpoint in the roster (project-config-template/review-loop-config.md), or in a verification_author override block of .claude/review-loop-config.md (l4 does not require it)',
      );
    }
  } else {
    seats.push({
      seat_id: 'verification_author',
      tuple: resolvedTuple(
        'verification_author',
        resolved.verification_author_runner,
        resolved.verification_author_engine,
        resolved.verification_author_effort,
        resolved.verification_author_endpoint,
        resolved.verification_author_family,
        'strict /l5 verification-author tuple',
      ),
    });
  }

  if (!qcPanelResolved(resolved)) {
    if (profile.qc_panel === 'required') {
      fail('strict_l5_provider_roster_incomplete', 'strict /l5 exact QC roster is incomplete');
    }
  } else {
    for (const [index, seat] of resolved.qc_panel_seats.entries()) {
      seats.push({
        seat_id: `qc:${index + 1}`,
        tuple: normalizeStrictTuple(seat, `strict /l5 QC tuple ${index + 1}`),
      });
    }
  }

  const fallbackRows = resolved.fallback_ladder === undefined
    ? []
    : resolved.fallback_ladder;
  if (!Array.isArray(fallbackRows)) {
    fail('strict_l5_provider_roster_incomplete', 'strict /l5 fallback roster is invalid');
  }
  for (const [index, row] of fallbackRows.entries()) {
    if (!isRecord(row)) {
      fail('strict_l5_provider_tuple_unresolved', `strict /l5 fallback ${index + 1} is invalid`);
    }
    const tuple = resolvedTuple(
      'reviewer',
      row.runner,
      row.model,
      row.effort,
      row.endpoint === undefined ? null : row.endpoint,
      row.family,
      `strict /l5 fallback tuple ${index + 1}`,
    );
    if (resolved.provider_readiness_fallback_family_constraint === 'different'
        && tuple.family === resolved.reviewer_family) {
      fail(
        'strict_l5_provider_fallback_family_violation',
        'strict /l5 fallback family must differ from the primary reviewer family',
      );
    }
    seats.push({ seat_id: `reviewer:fallback:${index + 1}`, tuple });
  }

  const sorted = seats.sort(tupleSort);
  const seen = new Set();
  for (const entry of sorted) {
    const key = tupleMatchKey(entry.tuple);
    if (seen.has(key)) {
      fail('strict_l5_provider_tuple_duplicate', 'strict /l5 invocation roster contains a duplicate tuple');
    }
    seen.add(key);
  }

  const policy = validateStrictL5ProviderPolicy();
  const byTuple = new Map(policy.map((entry) => [tupleMatchKey(entry.tuple), entry]));

  // Canonical-policy coverage is ADVISORY, not a gate (Board decision 2026-08-16,
  // project/plans/_archive/2026/08/2026-08-16-owner-kernel-retirement.md P4).
  //
  // History: coverage started as a hard pre-spend block (the compiled policy was
  // the single legal roster), then grew an explicit opt-out
  // (`strict_l5_policy_override: <reason>`, 8b443bf8) because a certification
  // ceremony per model swap blocked ordinary operator choice. The retirement
  // plan finishes that move: what the check is FOR is stopping an UNNOTICED run
  // on unevidenced engines, and that property needs a warning that is loud and
  // recorded — not a refusal. So every derivation over a non-canonical roster
  // proceeds; each uncertified seat carries `claim_id: null` instead of
  // borrowing a certified one; the result reports `policy_override` (reason =
  // the operator's configured `strict_l5_policy_override` string, or
  // `advisory_default` when none is configured) so downstream can always tell a
  // certified bundle from an uncertified one. A byte-canonical roster derives
  // silently with `policy_override: null` — identical to the historical strict
  // pass. Pipeline-consistency checks (bootstrap→probe→consume digest binding,
  // replay/substitution detection) are NOT part of this family and stay hard.
  const overrideReason = typeof resolved.strict_l5_policy_override === 'string'
    ? resolved.strict_l5_policy_override.trim()
    : '';
  const uncertified = [];
  const invocationPolicy = sorted.map((seat) => {
    const match = byTuple.get(tupleMatchKey(seat.tuple));
    if (!match) {
      uncertified.push({ seat_id: seat.seat_id, tuple: seat.tuple });
      return { seat_id: seat.seat_id, claim_id: null, tuple: seat.tuple };
    }
    return {
      seat_id: seat.seat_id,
      claim_id: match.claim_id,
      tuple: seat.tuple,
    };
  });
  const certifiedClaimIds = new Set(
    invocationPolicy.map((entry) => entry.claim_id).filter((id) => id !== null),
  );
  const drifted = uncertified.length > 0
    || sorted.length !== policy.length
    || certifiedClaimIds.size !== policy.length;
  const reason = overrideReason.length > 0 ? overrideReason : 'advisory_default';
  if (drifted && uncertified.length > 0) {
    // stderr, every derivation, never once-per-process: a warning that scrolls
    // past on the first run and stays silent afterwards is how a deviation
    // stops being a decision and starts being invisible.
    const seats = uncertified.map((entry) => `${entry.seat_id}=${entry.tuple.runner}/${entry.tuple.model}`);
    process.stderr.write(
      `strict /l5 POLICY OVERRIDE — ${uncertified.length} seat(s) run without a capability claim: `
      + `${seats.join(', ')} — reason: ${reason}\n`,
    );
  } else if (drifted) {
    // v2.36.8: every seat is certified but the roster is not the byte-canonical policy
    // (an l4 subset, or a short panel). Still recorded as policy_override so downstream
    // can tell it from a canonical bundle, but it is not an OVERRIDE — say what it is
    // instead of printing a zero-seat override line on every l4 derivation.
    process.stderr.write(
      `strict /l5 policy note — roster is a ${sorted.length}-of-${policy.length} subset of the frozen policy, `
      + `every seat certified — reason: ${reason}\n`,
    );
  }
  return deepFreeze({
    invocation_policy: invocationPolicy,
    roster_digest: canonicalDigest(invocationPolicy.map((entry) => ({
      seat_id: entry.seat_id,
      tuple: entry.tuple,
    }))),
    policy_digest: STRICT_L5_PROVIDER_POLICY_DIGEST,
    claim_ids: [...STRICT_L5_CLAIM_IDS],
    policy_override: drifted
      ? deepFreeze({ reason, uncertified_seats: deepFreeze(uncertified) })
      : null,
  });
}

function providerTupleKey(value) {
  if (!isRecord(value)) return null;
  const projected = {};
  for (const field of PROVIDER_TUPLE_KEYS) projected[field] = value[field];
  // BL-0446: qualification lookup is a model-keyed comparison too.
  projected.model = String(projected.model).toLowerCase();
  try {
    return canonicalDigest(projected);
  } catch (_error) {
    return null;
  }
}

function readinessRosterTuples(roster) {
  if (!Array.isArray(roster)) {
    fail('strict_l5_provider_readiness_invalid', 'strict /l5 readiness roster is invalid');
  }
  const output = [];
  for (const seat of roster) {
    if (!isRecord(seat) || !isRecord(seat.tuple) || typeof seat.family !== 'string') {
      fail('strict_l5_provider_readiness_invalid', 'strict /l5 readiness seat is invalid');
    }
    output.push(normalizeStrictTuple({ ...seat.tuple, family: seat.family }));
    if (!Array.isArray(seat.fallbacks)) {
      fail('strict_l5_provider_readiness_invalid', 'strict /l5 readiness fallbacks are invalid');
    }
    for (const fallback of seat.fallbacks) {
      output.push(normalizeStrictTuple({ ...fallback.tuple, family: fallback.family }));
    }
  }
  return output.sort((left, right) => tupleSort({ tuple: left }, { tuple: right }));
}

function validateCollectedBundle(bundle, matched) {
  if (!isRecord(bundle)
      || !isRecord(bundle.receipt)
      || !Array.isArray(bundle.roster)
      || !isRecord(bundle.policy)) {
    fail('strict_l5_provider_probe_failed', 'strict /l5 live readiness collector returned no bundle');
  }
  const expectedTuples = matched.invocation_policy.map((entry) => entry.tuple);
  const observedTuples = readinessRosterTuples(bundle.roster);
  // BL-0446: observed-vs-expected roster comparison lowercases model only.
  const matchable = (tuples) => tuples.map((tuple) => ({ ...tuple, model: String(tuple.model).toLowerCase() }));
  if (canonicalDigest(matchable(observedTuples)) !== canonicalDigest(matchable(expectedTuples))) {
    fail('strict_l5_provider_roster_drift', 'strict /l5 live readiness roster drifted');
  }
  if (bundle.receipt.roster_digest !== canonicalDigest(bundle.roster.map((seat) => ({
    seat_id: seat.seat_id,
    required: seat.required,
    family: seat.family,
    tuple: seat.tuple,
    fallbacks: seat.fallbacks.map((fallback, index) => ({
      order: index + 1,
      family: fallback.family,
      tuple: fallback.tuple,
    })),
  })))) {
    fail('strict_l5_provider_roster_drift', 'strict /l5 readiness receipt roster digest drifted');
  }
  return bundle;
}

function createStrictL5ProviderBootstrap(options = {}, hostDependencies = {}) {
  if (!isRecord(options)
      || Object.keys(options).some((key) => key !== 'cwd' && key !== 'level' && key !== 'reviewOnly')
      || (options.reviewOnly !== undefined && typeof options.reviewOnly !== 'boolean')
      || (options.cwd !== undefined && typeof options.cwd !== 'string')
      || (options.level !== undefined && !STRICT_LEVELS.includes(options.level))) {
    fail(
      'strict_l5_provider_bootstrap_invalid',
      'strict /l4|l5|l6 bootstrap accepts only a host cwd and level (l4, l5 or l6)',
    );
  }
  const strictLevel = options.level || 'l5';
  const reviewOnly = options.reviewOnly === true;
  if (!isRecord(hostDependencies)
      || Object.keys(hostDependencies).some((key) => !new Set([
        'collectReadiness',
        'now',
        'resolvedRoster',
      ]).has(key))) {
    fail('strict_l5_provider_bootstrap_invalid', 'strict /l5 host dependencies are invalid');
  }
  const cwd = options.cwd || process.cwd();
  let resolved = hostDependencies.resolvedRoster;
  if (!resolved) {
    const result = resolveReviewLoopJson(['--check-scorecard'], { cwd, env: process.env });
    if (result.error || result.status !== 0 || result.parseError || !result.result) {
      fail('strict_l5_provider_roster_unavailable', 'strict /l5 review roster resolution failed');
    }
    resolved = result.result;
  }
  const matched = deriveStrictL5InvocationPolicy(resolved, strictLevel, { reviewOnly });
  const projection = projectRosterForLevel(resolved, strictLevel, reviewOnly);
  resolved = projection.roster;
  const authorizedProviderTuples = new Set(
    matched.invocation_policy.map((entry) => providerTupleKey(entry.tuple)),
  );
  const qualificationProvider = createQualificationProvider({
    providerId: `strict-l5:${matched.policy_digest}`,
    qualify: (tuple) => authorizedProviderTuples.has(providerTupleKey(tuple)),
  });
  const collectReadiness = hostDependencies.collectReadiness || collectProviderReadinessBundle;
  if (typeof collectReadiness !== 'function') {
    fail('strict_l5_provider_bootstrap_invalid', 'strict /l5 readiness collector is invalid');
  }
  const now = hostDependencies.now || (() => new Date().toISOString());
  if (typeof now !== 'function') {
    fail('strict_l5_provider_bootstrap_invalid', 'strict /l5 invocation clock is invalid');
  }
  let cachedBundle = null;
  const issuedBundles = new WeakSet();
  const providerReadinessAuthority = (request = {}) => {
    if (!isRecord(request) || !isRecord(request.roster)) {
      fail('strict_l5_provider_roster_unavailable', 'strict /l5 invocation roster is missing');
    }
    const requested = deriveStrictL5InvocationPolicy(request.roster, strictLevel, { reviewOnly });
    if (requested.roster_digest !== matched.roster_digest) {
      fail('strict_l5_provider_roster_drift', 'strict /l5 invocation roster changed after bootstrap');
    }
    if (cachedBundle) return cachedBundle;
    const invokedAt = now();
    let collected;
    try {
      collected = collectReadiness({
        cwd,
        now: invokedAt,
        probe: true,
        qualificationProvider,
        resolvedRoster: resolved,
      });
    } catch (error) {
      fail(
        'strict_l5_provider_probe_failed',
        `strict /l5 live readiness probe failed: ${error.message || String(error)}`,
      );
    }
    validateCollectedBundle(collected, matched);
    cachedBundle = deepFreeze({
      schema_version: 1,
      artifact_type: 'strict_l5_provider_readiness_bundle',
      strict_level: strictLevel,
      invoked_at: invokedAt,
      policy_digest: matched.policy_digest,
      claim_ids: [...matched.claim_ids],
      roster_digest: matched.roster_digest,
      observation_digest: collected.receipt.observation_digest,
      receipt: collected.receipt,
      roster: collected.roster,
      policy: collected.policy,
    });
    issuedBundles.add(cachedBundle);
    return cachedBundle;
  };
  authorityState.set(providerReadinessAuthority, {
    issuedBundles,
    qualificationProvider,
    matched,
    strictLevel,
    reviewOnly,
  });
  return deepFreeze({
    roster: resolved,
    qualificationProvider,
    providerReadinessAuthority,
    policy_digest: matched.policy_digest,
    claim_ids: [...matched.claim_ids],
    roster_digest: matched.roster_digest,
    strict_level: strictLevel,
    roster_profile: {
      level: strictLevel,
      ...(reviewOnly ? { review_only: true } : {}),
      omitted_seats: [...projection.omitted_seats],
    },
  });
}

function isStrictL5ProviderReadinessAuthority(authority) {
  return authorityState.has(authority);
}

function consumeStrictL5ProviderReadiness(authority, bundle, context = {}) {
  const state = authorityState.get(authority);
  if (!state || !isRecord(bundle) || !state.issuedBundles.has(bundle)) {
    fail(
      'strict_l5_provider_serialized_replay',
      'strict /l5 readiness bundle is absent, foreign, serialized, or replayed',
    );
  }
  if (bundle.policy_digest !== state.matched.policy_digest) {
    fail('strict_l5_provider_policy_digest_drift', 'strict /l5 readiness policy digest drifted');
  }
  if (canonicalDigest(bundle.claim_ids) !== canonicalDigest(state.matched.claim_ids)) {
    fail('strict_l5_provider_claim_substitution', 'strict /l5 readiness claim IDs drifted');
  }
  if (bundle.roster_digest !== state.matched.roster_digest) {
    fail('strict_l5_provider_roster_drift', 'strict /l5 readiness roster digest drifted');
  }
  if (bundle.observation_digest !== bundle.receipt.observation_digest) {
    fail('strict_l5_provider_observation_drift', 'strict /l5 readiness observation digest drifted');
  }
  if (bundle.strict_level !== state.strictLevel || !STRICT_LEVELS.includes(bundle.strict_level)) {
    fail('strict_l5_provider_level_drift', 'strict /l4|l5|l6 readiness bundle level drifted');
  }
  const requested = deriveStrictL5InvocationPolicy(context.roster, state.strictLevel, {
    reviewOnly: state.reviewOnly === true,
  });
  if (requested.roster_digest !== state.matched.roster_digest) {
    fail('strict_l5_provider_roster_drift', 'strict /l5 consume roster drifted');
  }
  const result = consumeProviderReadinessBeforeSpend(bundle.receipt, {
    roster: bundle.roster,
    policy: bundle.policy,
    now: context.now,
    qualificationProvider: state.qualificationProvider,
  });
  if (result.status !== 'ready') {
    fail(
      'strict_l5_provider_not_ready',
      'strict /l5 provider readiness is not usable now',
      providerReadinessDiagnostics(bundle.receipt),
    );
  }
  return deepFreeze({
    ...result,
    strict_level: state.strictLevel,
    invoked_at: bundle.invoked_at,
    policy_digest: bundle.policy_digest,
    claim_ids: [...bundle.claim_ids],
    roster_digest: bundle.roster_digest,
    observation_digest: bundle.observation_digest,
  });
}

module.exports = {
  LEVEL_ROSTER_PROFILE,
  STRICT_L5_CLAIM_IDS,
  STRICT_L5_PROVIDER_POLICY,
  STRICT_L5_PROVIDER_POLICY_DIGEST,
  StrictL5ProviderBootstrapError,
  consumeStrictL5ProviderReadiness,
  createStrictL5ProviderBootstrap,
  deriveStrictL5InvocationPolicy,
  isStrictL5ProviderReadinessAuthority,
  providerReadinessDiagnostics,
  validateStrictL5ProviderPolicy,
};
