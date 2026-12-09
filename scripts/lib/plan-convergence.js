'use strict';

// Plan loop side of loop-convergence (policy version 2). Pure functions: dispatch-plan-review.js feeds the
// generation's findings and the carried state in, writes the returned `block` into the artifact (the checker
// re-derives it with verifyConvergenceBlock) and lets `stopDecision` override the legacy stop reason.
// Built-ins only. Spec: project/plans/2026-12-06-loop-convergence.md rules 1-7, D1-D8.

const lc = require('./loop-convergence');
const rr = require('./repair-recheck');

// Returns {anchor, status}: status ok | ambiguous | unresolved. An explicit section_anchor wins when it names a real
// anchor; otherwise the surface must match exactly one heading. No key is manufactured for an unresolved surface.
function locate(surface, sections, sectionAnchor) {
  const anchors = new Set(sections.map((s) => s.anchor));
  if (typeof sectionAnchor === 'string' && sectionAnchor) {
    return anchors.has(sectionAnchor) ? { anchor: sectionAnchor, status: 'ok' } : { anchor: null, status: 'unresolved' };
  }
  const text = String(surface || '');
  const hash = /#([^\s),]+)/g;
  let match;
  const hashed = new Set();
  while ((match = hash.exec(text))) if (anchors.has(match[1])) hashed.add(match[1]);
  // two distinct explicit anchors in one surface cannot be told apart: never take the first
  if (hashed.size > 1) return { anchor: null, status: 'ambiguous' };
  if (hashed.size === 1) return { anchor: [...hashed][0], status: 'ok' };
  const lowered = text.toLowerCase();
  const hits = sections.filter((section) => section.heading && lowered.includes(section.heading.trim().toLowerCase()));
  if (hits.length === 1) return { anchor: hits[0].anchor, status: 'ok' };
  // several distinct headings named in one surface: no guess, the finding is ambiguous (and counts as new)
  if (hits.length > 1) return { anchor: null, status: 'ambiguous' };
  const slug = lc.slugAnchor(text, new Set(), 0);
  return anchors.has(slug) ? { anchor: slug, status: 'ok' } : { anchor: null, status: 'unresolved' };
}

function resolveAnchor(surface, sections, sectionAnchor) {
  const found = locate(surface, sections, sectionAnchor);
  return found.anchor || `unresolved-${lc.slugAnchor(String(surface || ''), new Set(), 0)}`;
}

// The prior-check input is an evidence envelope, never a bare array: who answered (a seat of a family other than
// depth-0's), on which snapshot (plan_sha256), the roster / exclusions, and the raw answer text the per-kind results are
// parsed from. A missing, same-family, stale-snapshot or incomplete answer yields {results: null} (unanswered).
function validatePriorChecks(envelope, { planSha256, priorBlockers, depth0Family }) {
  const bad = (error) => ({ results: null, evidence: null, error });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return bad('prior checks must be an evidence object');
  if (envelope.plan_sha256 !== planSha256) return bad('prior checks are bound to a different plan snapshot');
  const seat = envelope.seat;
  if (!seat || typeof seat.seat_id !== 'string' || typeof seat.family !== 'string' || !seat.family
      || seat.family === 'unknown' || seat.family === depth0Family) {
    return bad('prior checks need an answering seat of a known family other than the implementer family');
  }
  if (!Array.isArray(envelope.roster) || !Array.isArray(envelope.excluded_seats)) return bad('prior checks must record roster and excluded_seats');
  // #3: the family comes from the roster entry, never from the envelope's own claim; an excluded or unlisted seat cannot answer.
  const rosterEntry = envelope.roster.find((r) => r && r.seat_id === seat.seat_id);
  if (!rosterEntry) return bad('prior checks seat is not in the recorded roster');
  if (rosterEntry.family !== seat.family) return bad('prior checks seat family does not match its roster entry');
  if (envelope.excluded_seats.some((x) => x && (x === seat.seat_id || x.seat_id === seat.seat_id))) return bad('prior checks seat is in excluded_seats');
  if (typeof envelope.raw !== 'string' || !envelope.raw.trim()) return bad('prior checks must carry the raw seat answer');
  const kindById = {};
  for (const blocker of priorBlockers || []) kindById[blocker.id] = blocker.kind;
  const checked = rr.validateAnswer(rr.parseAnswerText(envelope.raw), (priorBlockers || []).map((b) => b.id), kindById);
  if (!checked.ok) return bad(checked.error);
  return {
    results: checked.results,
    evidence: {
      plan_sha256: envelope.plan_sha256,
      seat: { seat_id: seat.seat_id, family: seat.family },
      roster: envelope.roster,
      excluded_seats: envelope.excluded_seats,
      raw: envelope.raw,
    },
    error: null,
  };
}

function snapshot(planText) {
  return lc.planSections(planText).map((s) => ({ anchor: s.anchor, sha256: s.sha256 }));
}

// findings: the normalized plan-review findings AFTER dispositions and demotion.
// state: the carried `convergence` state (null at generation 1).
function derivePlanConvergence({ generation, findings, planText, planSha256, rubricIds, state, priorCheckResults, priorCheckEvidence, handoffReason, handoffThreshold }) {
  const prev = state || { open_history: [], prior_blockers: [], sections: null, plan_sha256: null };
  const sections = lc.planSections(planText);
  const curSnap = sections.map((s) => ({ anchor: s.anchor, sha256: s.sha256 }));
  const changedAnchors = prev.sections ? lc.changedLoci(prev.sections, curSnap) : new Set();
  const changedKeys = [];
  for (const rid of rubricIds) for (const anchor of changedAnchors) changedKeys.push(lc.planLocusKey(rid, anchor));
  const changed = { anchors: [...changedAnchors], paths: [] };

  const rows = [];
  const newRejectedIds = [];
  const pendingIds = [];
  const unresolvedLoci = [];
  for (const f of findings) {
    const located = locate(f.affected_surface, sections, f.section_anchor);
    // The locus of an unresolved surface is keyed by the finding itself, so it can never join another blocker.
    const anchor = located.anchor || `unresolved:${f.fingerprint}`;
    if (!located.anchor) unresolvedLoci.push(f.fingerprint);
    // An ambiguous surface cannot be shown unchanged, so it is a new finding rather than an out_of_scope one.
    if (located.status === 'ambiguous') changedKeys.push(lc.planLocusKey(f.rubric_id, anchor));
    // Only an explicit depth-0 ruling admits a blocker; a candidate without one stays pending, a rejected one is tracked
    // as a refuted blocker until a cross-family seat verifies the refutation.
    const blocking = f.candidate_blocker === true && f.disposition === 'accepted_blocker';
    if (f.candidate_blocker === true && f.disposition === 'rejected') newRejectedIds.push(f.fingerprint);
    if (f.candidate_blocker === true && !f.disposition) pendingIds.push(f.fingerprint);
    rows.push({
      id: f.fingerprint,
      locus_key: lc.planLocusKey(f.rubric_id, anchor),
      anchor: located.anchor || null,
      severity: blocking ? 'blocking' : 'note',
      failure_scenario: f.failure_scenario || '',
      introduced_by_change: f.introduced_by_change === true,
      cites_changed: lc.citesChangedLocus(f.failure_scenario, changed),
      disposition: f.disposition || null,
    });
  }

  // A `fixed` answer cannot close a blocker whose section no longer exists (or is ambiguous): it stays open for depth-0.
  const liveAnchors = new Set(sections.map((s) => s.anchor));
  let effectiveChecks = priorCheckResults == null ? null : priorCheckResults;
  if (effectiveChecks) {
    const lost = new Set(prev.prior_blockers.filter((b) => b.anchor && !liveAnchors.has(b.anchor)).map((b) => b.id));
    effectiveChecks = effectiveChecks.map((r) => (lost.has(r.id) && r.status === 'fixed'
      ? { ...r, status: 'not_fixed', reason: `${r.reason || ''} [locus_missing: section anchor no longer exists]`.trim() }
      : r));
  }

  const input = {
    generation,
    findings: rows,
    pendingIds,
    priorBlockers: prev.prior_blockers,
    changedLocusKeys: changedKeys,
    priorCheckResults: effectiveChecks,
    digestUnchanged: prev.plan_sha256 != null && prev.plan_sha256 === planSha256,
    newRejectedIds,
    openHistoryPrev: prev.open_history,
    handoffReason: handoffReason || null,
  };
  // generation 1 has no prior blockers, so "no prior_checks" is not an unanswered check
  const planCap = rr.generationCapFor(lc.POLICY_VERSION, 'plan');
  const derived = lc.deriveGeneration({ ...input, loopKind: 'plan', cap: planCap });

  const block = {
    policy_version: lc.POLICY_VERSION,
    loop_kind: 'plan',
    generation,
    findings: derived.classified,
    prior_blockers: prev.prior_blockers,
    changed_loci: changedKeys,
    prior_checks: input.priorCheckResults,
    ...(priorCheckEvidence ? { prior_check_evidence: priorCheckEvidence } : {}),
    pending_ids: pendingIds,
    unresolved_loci: unresolvedLoci,
    digest_unchanged: input.digestUnchanged,
    new_rejected_ids: newRejectedIds,
    open_history: derived.open_history,
    open: derived.open,
    outcome: derived.outcome,
    handoff_reason: derived.handoff_reason,
    ...(derived.outcome === 'cap' && generation >= planCap && derived.open.count > 0 && !derived.handoff_reason
      ? { cap_action: 'split_or_rewrite' } : {}),
    // the facts a caller-attested handoff stands on, so the checker can test them against the hard limits
    ...(['plan_growth_hard_stop', 'caller_generation_cap'].includes(derived.handoff_reason) && handoffThreshold
      ? { handoff_threshold: handoffThreshold } : {}),
  };

  // Blockers carried into the next generation: every still-open item, with its locus.
  const locusOf = new Map(rows.map((r) => [r.id, r.locus_key]));
  const anchorOf = new Map(prev.prior_blockers.map((b) => [b.id, b.anchor]));
  for (const f of findings) anchorOf.set(f.fingerprint, locate(f.affected_surface, sections, f.section_anchor).anchor);
  for (const b of prev.prior_blockers) locusOf.set(b.id, b.locus_key);
  const next = {
    open_history: derived.open_history,
    prior_blockers: derived.open.items.map((item) => ({
      id: item.id,
      locus_key: locusOf.get(item.id),
      anchor: anchorOf.get(item.id) || null,
      kind: item.kind === 'rejected' || item.kind === 'refuted' ? 'refuted' : 'accepted',
      status: 'open',
    })),
    sections: curSnap,
    plan_sha256: planSha256,
  };
  return { block, next };
}

// Depth-0 has ruled on the previous generation's candidates (`findings`, dispositions applied; `rows` are that
// generation's classified convergence rows). A rejected one becomes a refuted blocker, one ruled not blocking leaves the
// open set, a candidate that stayed pending enters it only now, and a reworded finding that joined an earlier blocker
// keeps that blocker's identity instead of opening a second item under its own fingerprint.
function foldDeferredRulings({ priorBlockers, findings, rows }) {
  const ruled = new Map(findings.map((finding) => [finding.fingerprint, finding.disposition]));
  const known = new Set(priorBlockers.map((blocker) => blocker.id));
  const prevRows = new Map((rows || []).map((row) => [row.id, row]));
  const folded = priorBlockers
    .filter((blocker) => !ruled.has(blocker.id) || ['accepted_blocker', 'rejected'].includes(ruled.get(blocker.id)))
    .map((blocker) => (ruled.get(blocker.id) === 'rejected' ? { ...blocker, kind: 'refuted' } : blocker));
  for (const finding of findings) {
    if (!finding.candidate_blocker || known.has(finding.fingerprint)) continue;
    const row = prevRows.get(finding.fingerprint);
    if (row && row.class === 're_raised' && row.joins !== undefined) {
      if (finding.disposition === 'accepted_blocker' && !known.has(row.joins)) {
        folded.push({
          id: row.joins, locus_key: row.locus_key, anchor: row.anchor || null, kind: 'accepted', status: 'open',
        });
        known.add(row.joins);
      } else if (finding.disposition === 'rejected') {
        folded.push({
          id: finding.fingerprint, locus_key: row.locus_key, anchor: row.anchor || null, kind: 'refuted', status: 'open',
        });
        known.add(finding.fingerprint);
      }
      continue;
    }
    if (!row || row.class !== 'new' || !['accepted_blocker', 'rejected'].includes(finding.disposition)) continue;
    folded.push({
      id: finding.fingerprint,
      locus_key: row.locus_key,
      anchor: row.anchor || null,
      kind: finding.disposition === 'rejected' ? 'refuted' : 'accepted',
      status: 'open',
    });
  }
  return folded;
}

const CAP_REASONS = new Set(['generation_cap_with_accepted_blockers', 'generation_cap_requires_depth_0_adjudication']);

// g1 and g2 keep the full manifest. From g3 the plan loop sends one cross-family seat.
// Prefer a seat that raised a blocking finding in the previous generation when that seat is outside
// the implementer family. Otherwise walk the manifest in order, cross-family only, and rotate by generation.
function selectPlanReviewSeats({ generation, seats, priorCriticalSeatIds, depth0Family }) {
  const list = Array.isArray(seats) ? seats.filter((seat) => seat && seat.id) : [];
  if (!Number.isInteger(generation) || generation < 3) {
    return { mode: 'full', chosen_seat: null, reason: 'full_panel', seat_ids: list.map((seat) => seat.id) };
  }
  const byId = new Map(list.map((seat) => [seat.id, seat]));
  const cross = list.filter((seat) => seat.family && seat.family !== depth0Family && seat.family !== 'unknown');
  const critical = (priorCriticalSeatIds || []).filter((id) => byId.has(id));
  for (const id of critical) {
    const seat = byId.get(id);
    if (seat.family && seat.family !== depth0Family && seat.family !== 'unknown') {
      return { mode: 'single', chosen_seat: id, reason: 'prior_critical_cross_family', seat_ids: [id] };
    }
  }
  if (cross.length === 0) {
    return { mode: 'single', chosen_seat: null, reason: 'no_cross_family_seat', seat_ids: [] };
  }
  const chosen = cross[(generation - 3) % cross.length];
  return {
    mode: 'single',
    chosen_seat: chosen.id,
    reason: critical.length ? 'prior_critical_same_family_rotated' : 'rotate_cross_family',
    seat_ids: [chosen.id],
  };
}

// opts.depth0Family is the checker's own depth-0 family; the recorded depth0_family is never trusted to steer the pick.
function verifySeatSelection(artifact, opts = {}) {
  const generation = artifact && artifact.generation;
  const sel = artifact && artifact.seat_selection;
  if (!Number.isInteger(generation) || generation < 3) {
    if (sel && sel.mode && sel.mode !== 'full') return 'generation under 3 records a single-seat selection';
    return null;
  }
  if (!sel || typeof sel !== 'object' || !Array.isArray(sel.seats)) return 'generation >= 3 plan artifact needs seat_selection';
  if (opts.depth0Family !== undefined && sel.depth0_family !== opts.depth0Family) {
    return `seat_selection depth0_family ${JSON.stringify(sel.depth0_family)} does not match the checker's ${JSON.stringify(opts.depth0Family)}`;
  }
  const expected = selectPlanReviewSeats({
    generation,
    seats: sel.seats,
    priorCriticalSeatIds: sel.prior_critical_seat_ids,
    depth0Family: opts.depth0Family !== undefined ? opts.depth0Family : sel.depth0_family,
  });
  if (sel.mode !== expected.mode || sel.chosen_seat !== expected.chosen_seat || sel.reason !== expected.reason) {
    return `seat_selection does not match the rule (recorded ${sel.mode}/${sel.chosen_seat}/${sel.reason}, derived ${expected.mode}/${expected.chosen_seat}/${expected.reason})`;
  }
  const reviewed = (artifact.reviewer_verdicts || []).map((row) => row.seat_id);
  // A handoff that stopped before any seat was reviewed (unanswered prior checks, policy stop, transport exhausted)
  // legitimately carries no reviewer verdict; a READY / converged artifact never does.
  const claimsReady = artifact.verdict === 'READY' || artifact.policy_reason === 'converged_no_open_blockers';
  const handoffNoReview = reviewed.length === 0 && !claimsReady
    && (artifact.policy_reason === 'prior_checks_unanswered' || ['policy_stop', 'transport_exhausted'].includes(artifact.transport_status));
  if (handoffNoReview) return null;
  if (typeof expected.chosen_seat !== 'string' || expected.chosen_seat.length === 0) {
    return `generation >= 3 plan artifact has no cross-family seat to review (${expected.reason})`;
  }
  if (reviewed.length !== 1 || reviewed[0] !== expected.chosen_seat) {
    return `generation >= 3 must review exactly the chosen seat ${expected.chosen_seat}, got ${JSON.stringify(reviewed)}`;
  }
  return null;
}

// base: the legacy decision {verdict, terminal, reason, repairAuthorized}. Version 2 drives repair authorization,
// terminal status and verdict from the derived outcome: converged ends the loop (READY only when every seat said READY),
// diverging / cap hand the open items to the PM under the handoff reason, continue holds a terminal legacy decision
// open while a prior blocker or rejection is unverified.
function stopDecision({ generation, maxGenerations, base, outcome, allReady = false, openCount = 0, handoffReason = null }) {
  const out = { ...base };
  if (outcome === 'converged') {
    // a legacy cap STOP counted candidates that v2 classified as non-blocking: converged overrides it
    if (base.terminal && !CAP_REASONS.has(base.reason)) return base;
    return { ...out, verdict: allReady ? 'READY' : 'CONDITIONAL', terminal: true, reason: 'converged_no_open_blockers', repairAuthorized: false };
  }
  if (outcome === 'diverging') {
    return { ...out, verdict: 'CONDITIONAL', terminal: true, reason: 'diverging', repairAuthorized: false };
  }
  if (outcome === 'cap' || generation >= maxGenerations) {
    // a caller ceiling keeps the legacy cap reasons (accepted blockers -> STOP, candidates -> depth-0 adjudication)
    if (handoffReason === 'caller_generation_cap' && base.terminal && base.verdict !== 'READY' && CAP_REASONS.has(base.reason)) return out;
    if (handoffReason) {
      return { ...out, verdict: 'CONDITIONAL', terminal: true, reason: handoffReason, repairAuthorized: false };
    }
    if (base.terminal && base.verdict !== 'READY' && CAP_REASONS.has(base.reason)) return out;
    return { ...out, verdict: 'CONDITIONAL', terminal: true, reason: 'generation_cap_requires_depth_0_adjudication', repairAuthorized: false };
  }
  // continue: the legacy READY / zero-accepts terminal is refused while a prior blocker or rejection is unverified
  if (base.terminal && (base.verdict === 'READY' || base.reason === 'nonblocking_conditional')) {
    return { ...out, verdict: 'CONDITIONAL', terminal: false, reason: openCount > 0 ? 'prior_blockers_unverified' : 'depth_0_adjudication_required', repairAuthorized: true };
  }
  return out;
}

module.exports = {
  foldDeferredRulings, validatePriorChecks, derivePlanConvergence, stopDecision, snapshot, resolveAnchor,
  selectPlanReviewSeats, verifySeatSelection,
};
