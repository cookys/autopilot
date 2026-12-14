'use strict';

// Shared convergence arithmetic (plan loop, code loop, checker). Built-ins only.
// Spec: project/plans/2026-12-06-loop-convergence.md rules 1-7, D1-D10.

const crypto = require('crypto');
const repairRecheck = require('./repair-recheck');
const { demotionDecision } = require('./finding-class');

const POLICY_VERSION = 2;
// CAP is the code-loop ceiling. Plan receipts pass kind 'plan' (PLAN_CAP). Do not hardcode either number.
const CAP = repairRecheck.CODE_CAP;
const PLAN_CAP = repairRecheck.PLAN_CAP;
const HANDOFF_REASONS = ['refutation_fails', 'prior_checks_unanswered', 'plan_growth_hard_stop', 'caller_generation_cap'];
const OUTCOMES = ['converged', 'continue', 'diverging', 'cap'];

const ACCEPTED_STATUSES = new Set(['fixed', 'not_fixed']);
const REFUTED_STATUSES = new Set(['refutation_holds', 'refutation_fails']);
const CLOSED = new Set(['fixed', 'refutation_holds']);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function slugAnchor(headingText, taken, ordinal) {
  const norm = String(headingText).normalize('NFKC').toLowerCase();
  let slug = norm.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  if (!slug) slug = 'h' + ordinal;
  let candidate = slug;
  if (taken.has(candidate)) {
    let n = 2;
    while (taken.has(slug + '-' + n)) n += 1;
    candidate = slug + '-' + n;
  }
  taken.add(candidate);
  return candidate;
}

function fenceOpen(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  if (match[1][0] === '`' && match[2].includes('`')) return null;
  return { ch: match[1][0], len: match[1].length };
}

function fenceClose(line, open) {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  return match[1][0] === open.ch && match[1].length >= open.len;
}

function parseAtx(line) {
  const match = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(line);
  if (!match) return null;
  const heading = match[2].replace(/[ \t]+#+[ \t]*$/, '');
  return { level: match[1].length, heading };
}

function planSections(planText) {
  const text = String(planText);
  const pieces = text.split('\n');
  const headings = [];
  let offset = 0;
  let fence = null;
  for (let i = 0; i < pieces.length; i += 1) {
    const line = pieces[i].replace(/\r$/, '');
    if (fence) {
      if (fenceClose(line, fence)) fence = null;
    } else {
      const opened = fenceOpen(line);
      if (opened) fence = opened;
      else {
        const heading = parseAtx(line);
        if (heading) headings.push({ level: heading.level, heading: heading.heading, start: offset });
      }
    }
    offset += pieces[i].length + (i < pieces.length - 1 ? 1 : 0);
  }

  const taken = new Set();
  const sections = [];
  const first = headings.length ? headings[0].start : text.length;
  if (!headings.length || first > 0) {
    taken.add('preamble');
    const body = text.slice(0, first);
    sections.push({
      anchor: 'preamble',
      level: 0,
      heading: '',
      text: body,
      sha256: sha256(body),
    });
  }
  headings.forEach((heading, index) => {
    const end = index + 1 < headings.length ? headings[index + 1].start : text.length;
    const body = text.slice(heading.start, end);
    const anchor = slugAnchor(heading.heading, taken, index + 1);
    sections.push({
      anchor,
      level: heading.level,
      heading: heading.heading,
      text: body,
      sha256: sha256(body),
    });
  });
  return sections;
}

function planLocusKey(rubricId, anchor) {
  return sha256(JSON.stringify([rubricId, anchor]));
}

function codeLocusKey(cls, paths) {
  return sha256(JSON.stringify([cls, [...new Set(paths)].sort()]));
}

function changedLoci(prevSections, curSections) {
  const prev = new Map((prevSections || []).map((section) => [section.anchor, section.sha256]));
  const cur = new Map((curSections || []).map((section) => [section.anchor, section.sha256]));
  const changed = new Set();
  for (const [anchor, hash] of prev) {
    if (cur.get(anchor) !== hash) changed.add(anchor);
  }
  for (const anchor of cur.keys()) {
    if (!prev.has(anchor)) changed.add(anchor);
  }
  return changed;
}

function citesChangedLocus(failureScenario, changed) {
  const text = String(failureScenario || '');
  const anchors = new Set((changed && changed.anchors) || []);
  const paths = new Set((changed && changed.paths) || []);
  const hash = /#([^\s),]+)/g;
  let match;
  while ((match = hash.exec(text))) {
    if (anchors.has(match[1])) return true;
  }
  const tick = /`([^`]+)`/g;
  while ((match = tick.exec(text))) {
    const token = match[1];
    if (paths.has(token)) return true;
    const colon = token.lastIndexOf(':');
    if (colon > 0 && /^\d+$/.test(token.slice(colon + 1)) && paths.has(token.slice(0, colon))) return true;
  }
  return false;
}

function classifyFindings({ generation, findings, priorBlockers, locusChanged }) {
  const acceptedAt = new Map();
  const refutedAt = new Map();
  for (const blocker of priorBlockers || []) {
    if (blocker.kind === 'accepted' && !acceptedAt.has(blocker.locus_key)) acceptedAt.set(blocker.locus_key, blocker.id);
    if (blocker.kind === 'refuted' && !refutedAt.has(blocker.locus_key)) refutedAt.set(blocker.locus_key, blocker.id);
  }
  return (findings || []).map((finding) => {
    const acceptedId = acceptedAt.get(finding.locus_key);
    if (acceptedId !== undefined) {
      return { ...finding, class: 're_raised', reason: 'accepted_blocker_re_raised', joins: acceptedId };
    }
    if (generation >= 2 && finding.severity === 'blocking') {
      // depth0-R (PM ruling 01M9SS39Q6 item 3) + review astra D0R: the demotion decision runs
      // through the ONE shared precedence rule (finding-class demotionDecision — coverage class
      // first, then a missing reachable scenario), so admission, convergence and the finalized
      // draft never disagree on the reason for the same finding. `atGenerationFloor: true` marks
      // this arithmetic's generation >= 2 boundary as the cap gate for the coverage branch (the
      // same boundary the no-scenario branch has always used), so coverage demotion never fires
      // below generation 2 here either.
      const decision = demotionDecision(finding, {
        atGenerationFloor: true,
        blockingSeverity: (f) => f.severity === 'blocking',
      });
      if (decision.demoted) {
        return { ...finding, class: 'demoted', reason: decision.reason };
      }
    }
    if (refutedAt.has(finding.locus_key)) {
      if (!locusChanged(finding.locus_key)) {
        return { ...finding, class: 'out_of_scope', reason: 'refuted_re_raise_unchanged' };
      }
      return { ...finding, class: 'new', reason: null };
    }
    if (generation >= 2 && !locusChanged(finding.locus_key)) {
      if (finding.introduced_by_change === true && finding.cites_changed === true) {
        return { ...finding, class: 'new', reason: null };
      }
      return { ...finding, class: 'out_of_scope', reason: 'unchanged_locus_no_cited_change' };
    }
    return { ...finding, class: 'new', reason: null };
  });
}

const BLOCKER_KINDS = new Set(['accepted', 'refuted']);

function assertBlockerKinds(priorBlockers) {
  for (const blocker of priorBlockers || []) {
    if (!BLOCKER_KINDS.has(blocker.kind)) {
      throw new RangeError(`blocker ${blocker.id} has unknown kind ${JSON.stringify(blocker.kind)}; expected accepted or refuted`);
    }
  }
}

// Callers build reRaisedIds from this: only a blocking re_raised finding contests its prior blocker
// (a non-blocking note at the locus must not reopen a fixed blocker).
function reRaisedIdsOf(classified) {
  const ids = new Set();
  for (const finding of classified || []) {
    if (finding.class === 're_raised' && finding.severity === 'blocking' && finding.joins !== undefined) ids.add(finding.joins);
  }
  return [...ids];
}

function evaluatePriorChecks({ priorBlockers, results, digestUnchanged, reRaisedIds = [] }) {
  assertBlockerKinds(priorBlockers);
  const contested = new Set(reRaisedIds);
  if (results == null) {
    return {
      updated: (priorBlockers || []).map((blocker) => ({ id: blocker.id, status: 'open' })),
      unanswered: true,
    };
  }
  const byId = new Map();
  for (const result of results) byId.set(result.id, result.status);
  const updated = (priorBlockers || []).map((blocker) => {
    if (!byId.has(blocker.id)) return { id: blocker.id, status: 'open' };
    const allowed = blocker.kind === 'accepted' ? ACCEPTED_STATUSES : REFUTED_STATUSES;
    const status = byId.get(blocker.id);
    if (!allowed.has(status)) {
      throw new TypeError(`status ${status} is not valid for ${blocker.kind} blocker ${blocker.id}`);
    }
    let next = status;
    if (digestUnchanged && next === 'fixed') next = 'not_fixed';
    if (contested.has(blocker.id)) next = 'open';
    return { id: blocker.id, status: next };
  });
  return { updated, unanswered: false };
}

function computeOpen({ updated, priorBlockers, classified, newRejectedIds }) {
  const statusById = new Map();
  for (const blocker of priorBlockers || []) statusById.set(blocker.id, blocker.status || 'open');
  for (const row of updated || []) statusById.set(row.id, row.status);
  const items = [];
  const seen = new Set();
  for (const blocker of priorBlockers || []) {
    const status = statusById.get(blocker.id);
    if (CLOSED.has(status)) continue;
    items.push({ id: blocker.id, kind: blocker.kind, reason: status });
    seen.add(blocker.id);
  }
  for (const finding of classified || []) {
    if (finding.class !== 'new' || finding.severity !== 'blocking' || seen.has(finding.id)) continue;
    items.push({ id: finding.id, kind: 'new', reason: finding.reason || 'new' });
    seen.add(finding.id);
  }
  for (const id of newRejectedIds || []) {
    if (seen.has(id)) continue;
    items.push({ id, kind: 'rejected', reason: 'unverified_rejection' });
    seen.add(id);
  }
  return { items, count: items.length };
}

function resolveCap(cap, loopKind) {
  if (Number.isInteger(cap)) return cap;
  return loopKind === 'plan' ? PLAN_CAP : CAP;
}

function computeOutcome({ generation, openHistory, handoffReason = null, pendingCount = 0, cap = CAP }) {
  if (!Number.isInteger(generation) || generation < 1 || generation > cap) {
    throw new RangeError(`generation ${generation} is outside 1..${cap}`);
  }
  if (handoffReason != null && !HANDOFF_REASONS.includes(handoffReason)) {
    throw new RangeError(`unknown handoffReason ${handoffReason}`);
  }
  if (!Array.isArray(openHistory) || openHistory.length < generation) {
    throw new RangeError(`openHistory must cover generations 1..${generation}`);
  }
  const openG = openHistory[generation - 1];
  // pendingCount: candidates depth-0 has not ruled on yet; they are not open blockers but never converge the loop.
  if (openG === 0 && pendingCount === 0 && !handoffReason) return 'converged';
  if (handoffReason || generation >= cap) return 'cap';
  if (generation >= 3 && openG > 0 && openG >= openHistory[generation - 2]) return 'diverging';
  return 'continue';
}

// One generation, derived end to end. The loops call this when they write the receipt block and the
// checker calls it again on the recorded inputs, so both sides use the same arithmetic.
function deriveGeneration(input) {
  const {
    generation, findings, priorBlockers, changedLocusKeys, priorCheckResults,
    digestUnchanged, newRejectedIds, openHistoryPrev, handoffReason, pendingIds, cap, loopKind,
  } = input;
  const ceiling = resolveCap(cap, loopKind);
  const changed = new Set(changedLocusKeys || []);
  const classified = classifyFindings({
    generation, findings, priorBlockers, locusChanged: (key) => changed.has(key),
  });
  const checks = evaluatePriorChecks({
    priorBlockers,
    results: priorCheckResults == null ? null : priorCheckResults,
    digestUnchanged: Boolean(digestUnchanged),
    reRaisedIds: reRaisedIdsOf(classified),
  });
  const open = computeOpen({ updated: checks.updated, priorBlockers, classified, newRejectedIds });
  const openHistory = [...(openHistoryPrev || []), open.count];
  // D1/D2: unanswered checks after the retry, or a refutation that does not hold, hand the loop to the PM (cap).
  // plan_growth_hard_stop is an external fact passed in; the other two are derived here so the checker re-derives them.
  const pending = [...(pendingIds || [])];
  let effectiveReason = null;
  if (handoffReason === 'plan_growth_hard_stop') {
    effectiveReason = handoffReason;
  } else {
    if (generation >= 2 && (priorBlockers || []).length > 0) {
      if (checks.unanswered) effectiveReason = 'prior_checks_unanswered';
      else if (checks.updated.some((row) => row.status === 'refutation_fails')) effectiveReason = 'refutation_fails';
    }
    // caller_generation_cap only turns a would-be `continue` into a handoff; it never masks converged or a derived reason.
    if (!effectiveReason && handoffReason === 'caller_generation_cap'
      && computeOutcome({ generation, openHistory, handoffReason: null, pendingCount: pending.length, cap: ceiling }) === 'continue') {
      effectiveReason = handoffReason;
    }
  }
  const outcome = computeOutcome({
    generation, openHistory, handoffReason: effectiveReason, pendingCount: pending.length, cap: ceiling,
  });
  return {
    classified, updated: checks.updated, unanswered: checks.unanswered, open, open_history: openHistory, outcome,
    handoff_reason: effectiveReason, pending_ids: pending,
  };
}

// plan_growth_hard_stop and caller_generation_cap are caller-attested; the checker tests the recorded facts against the
// hard limits instead of trusting the reason. growth: ratio strictly above its stop ratio, which can only be lowered below
// the 1.5 hard ceiling; cap: a ceiling under the hard CAP that this generation has reached. Returns an error text or null.
const GROWTH_CEILING = 1.5;
function handoffThresholdError(block, loopKind) {
  const reason = block.handoff_reason;
  if (reason !== 'plan_growth_hard_stop' && reason !== 'caller_generation_cap') return null;
  const t = block.handoff_threshold;
  if (!t || typeof t !== 'object') return `${reason} needs a recorded handoff_threshold`;
  const ceiling = resolveCap(null, loopKind);
  if (reason === 'caller_generation_cap') {
    if (!Number.isInteger(t.max_generations) || t.max_generations < 1 || t.max_generations >= ceiling) {
      return `caller_generation_cap needs max_generations in 1..${ceiling - 1}, recorded ${t.max_generations}`;
    }
    return block.generation >= t.max_generations ? null : `generation ${block.generation} has not reached max_generations ${t.max_generations}`;
  }
  const g = t.growth_ratio;
  const stop = t.growth_stop_ratio;
  if (!g || !Number.isSafeInteger(g.numerator) || !Number.isSafeInteger(g.denominator) || g.numerator <= 0 || g.denominator <= 0) {
    return 'plan_growth_hard_stop needs an integer growth_ratio';
  }
  if (typeof stop !== 'number' || !(stop > 1) || stop > GROWTH_CEILING) {
    return `plan_growth_hard_stop needs growth_stop_ratio in (1, ${GROWTH_CEILING}], recorded ${stop}`;
  }
  return g.numerator / g.denominator > stop ? null : `growth ${g.numerator}/${g.denominator} does not exceed the stop ratio ${stop}`;
}

// Checker side: recompute a recorded convergence block and list every field that disagrees.
// opts.loopKind ('plan' | 'code') comes from the caller, who knows which receipt kind it is checking; the recorded
// block.loop_kind is never trusted to pick the cap, and a conflicting value is a mismatch. Without opts the legacy
// fallback reads block.loop_kind (unit tests of freshly derived blocks only).
function verifyConvergenceBlock(block, opts = {}) {
  const mismatches = [];
  const loopKind = opts.loopKind === 'plan' || opts.loopKind === 'code'
    ? opts.loopKind : (block.loop_kind === 'plan' ? 'plan' : 'code');
  if (opts.loopKind && block.loop_kind !== undefined && block.loop_kind !== opts.loopKind) {
    return { ok: false, mismatches: [`loop_kind: recorded ${JSON.stringify(block.loop_kind)} conflicts with the ${opts.loopKind} receipt`], derived: null };
  }
  let derived;
  try {
    derived = deriveGeneration({
      generation: block.generation,
      findings: (block.findings || []).map((f) => ({ ...f })),
      priorBlockers: block.prior_blockers,
      changedLocusKeys: block.changed_loci,
      priorCheckResults: block.prior_checks == null ? null : block.prior_checks,
      digestUnchanged: block.digest_unchanged,
      newRejectedIds: block.new_rejected_ids,
      openHistoryPrev: (block.open_history || []).slice(0, Math.max(0, (block.generation || 1) - 1)),
      handoffReason: ['plan_growth_hard_stop', 'caller_generation_cap'].includes(block.handoff_reason) ? block.handoff_reason : null,
      pendingIds: block.pending_ids,
      loopKind,
      cap: resolveCap(null, loopKind),
    });
  } catch (error) {
    return { ok: false, mismatches: [`recompute_failed: ${error.message}`], derived: null };
  }
  const thresholdError = handoffThresholdError(block, loopKind);
  if (thresholdError) mismatches.push(`handoff_threshold: ${thresholdError}`);
  const recorded = new Map((block.findings || []).map((f) => [f.id, f.class]));
  for (const row of derived.classified) {
    if (recorded.get(row.id) !== row.class) mismatches.push(`class of ${row.id}: recorded ${recorded.get(row.id)}, derived ${row.class}`);
  }
  const key = (items) => JSON.stringify((items || []).map((i) => [i.id, i.kind, i.reason]).sort());
  if (!block.open || key(block.open.items) !== key(derived.open.items)) mismatches.push('open items differ from the recomputed set');
  if (!block.open || block.open.count !== derived.open.count) mismatches.push(`open count: recorded ${block.open && block.open.count}, derived ${derived.open.count}`);
  if (JSON.stringify(block.open_history) !== JSON.stringify(derived.open_history)) mismatches.push('open_history differs from the recomputed history');
  if ((block.handoff_reason || null) !== derived.handoff_reason) mismatches.push(`handoff_reason: recorded ${block.handoff_reason || null}, derived ${derived.handoff_reason}`);
  if (block.outcome !== derived.outcome) mismatches.push(`outcome: recorded ${block.outcome}, derived ${derived.outcome}`);
  return { ok: mismatches.length === 0, mismatches, derived };
}

module.exports = {
  BLOCKER_KINDS,
  reRaisedIdsOf,
  deriveGeneration,
  verifyConvergenceBlock,
  POLICY_VERSION,
  CAP,
  PLAN_CAP,
  resolveCap,
  HANDOFF_REASONS,
  OUTCOMES,
  slugAnchor,
  planSections,
  planLocusKey,
  codeLocusKey,
  changedLoci,
  citesChangedLocus,
  classifyFindings,
  evaluatePriorChecks,
  computeOpen,
  computeOutcome,
};
