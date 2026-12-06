'use strict';

// Plan loop side of loop-convergence (policy version 2). Pure functions: dispatch-plan-review.js feeds the
// generation's findings and the carried state in, writes the returned `block` into the artifact (the checker
// re-derives it with verifyConvergenceBlock) and lets `stopDecision` override the legacy stop reason.
// Built-ins only. Spec: project/plans/2026-12-06-loop-convergence.md rules 1-7, D1-D8.

const lc = require('./loop-convergence');

function resolveAnchor(surface, sections) {
  const text = String(surface || '');
  const anchors = new Set(sections.map((s) => s.anchor));
  const hash = /#([^\s),]+)/g;
  let match;
  while ((match = hash.exec(text))) if (anchors.has(match[1])) return match[1];
  const lowered = text.toLowerCase();
  for (const section of sections) {
    if (section.heading && lowered.includes(section.heading.trim().toLowerCase())) return section.anchor;
  }
  const slug = lc.slugAnchor(text, new Set(), 0);
  return anchors.has(slug) ? slug : `unresolved-${slug}`;
}

function snapshot(planText) {
  return lc.planSections(planText).map((s) => ({ anchor: s.anchor, sha256: s.sha256 }));
}

// findings: the normalized plan-review findings AFTER dispositions and demotion.
// state: the carried `convergence` state (null at generation 1).
function derivePlanConvergence({ generation, findings, planText, planSha256, rubricIds, state, priorCheckResults, handoffReason }) {
  const prev = state || { open_history: [], prior_blockers: [], sections: null, plan_sha256: null };
  const sections = lc.planSections(planText);
  const curSnap = sections.map((s) => ({ anchor: s.anchor, sha256: s.sha256 }));
  const changedAnchors = prev.sections ? lc.changedLoci(prev.sections, curSnap) : new Set();
  const changedKeys = [];
  for (const rid of rubricIds) for (const anchor of changedAnchors) changedKeys.push(lc.planLocusKey(rid, anchor));
  const changed = { anchors: [...changedAnchors], paths: [] };

  const rows = [];
  const newRejectedIds = [];
  for (const f of findings) {
    const anchor = resolveAnchor(f.affected_surface, sections);
    const blocking = f.candidate_blocker === true && f.disposition !== 'rejected';
    if (f.candidate_blocker === true && f.disposition === 'rejected') newRejectedIds.push(f.fingerprint);
    rows.push({
      id: f.fingerprint,
      locus_key: lc.planLocusKey(f.rubric_id, anchor),
      severity: blocking ? 'blocking' : 'note',
      failure_scenario: f.failure_scenario || '',
      introduced_by_change: f.introduced_by_change === true,
      cites_changed: lc.citesChangedLocus(f.failure_scenario, changed),
      disposition: f.disposition || null,
    });
  }

  const input = {
    generation,
    findings: rows,
    priorBlockers: prev.prior_blockers,
    changedLocusKeys: changedKeys,
    priorCheckResults: priorCheckResults == null ? null : priorCheckResults,
    digestUnchanged: prev.plan_sha256 != null && prev.plan_sha256 === planSha256,
    newRejectedIds,
    openHistoryPrev: prev.open_history,
    handoffReason: handoffReason || null,
  };
  // generation 1 has no prior blockers, so "no prior_checks" is not an unanswered check
  const derived = lc.deriveGeneration(input);

  const block = {
    policy_version: lc.POLICY_VERSION,
    generation,
    findings: derived.classified,
    prior_blockers: prev.prior_blockers,
    changed_loci: changedKeys,
    prior_checks: input.priorCheckResults,
    digest_unchanged: input.digestUnchanged,
    new_rejected_ids: newRejectedIds,
    open_history: derived.open_history,
    open: derived.open,
    outcome: derived.outcome,
    handoff_reason: input.handoffReason,
  };

  // Blockers carried into the next generation: every still-open item, with its locus.
  const locusOf = new Map(rows.map((r) => [r.id, r.locus_key]));
  for (const b of prev.prior_blockers) locusOf.set(b.id, b.locus_key);
  const next = {
    open_history: derived.open_history,
    prior_blockers: derived.open.items.map((item) => ({
      id: item.id,
      locus_key: locusOf.get(item.id),
      kind: item.kind === 'rejected' || item.kind === 'refuted' ? 'refuted' : 'accepted',
      status: 'open',
    })),
    sections: curSnap,
    plan_sha256: planSha256,
  };
  return { block, next };
}

// base: the legacy decision {verdict, terminal, reason, repairAuthorized}. Version 2 lets the open-blocker
// outcome stop (diverging, cap) or hold (unverified prior blockers) the loop; `converged` leaves it as is.
function stopDecision({ generation, maxGenerations, base, outcome }) {
  if (outcome === 'converged') return base;
  const out = { ...base };
  if (outcome === 'diverging') {
    return { ...out, verdict: 'CONDITIONAL', terminal: true, reason: 'diverging', repairAuthorized: false };
  }
  if (outcome === 'cap' || generation >= maxGenerations) {
    if (base.terminal && base.verdict !== 'READY') return out;
    return { ...out, verdict: 'CONDITIONAL', terminal: true, reason: 'generation_cap_requires_depth_0_adjudication', repairAuthorized: false };
  }
  // continue: a READY freeze is refused while a prior blocker is unverified
  if (base.terminal && base.verdict === 'READY') {
    return { ...out, verdict: 'CONDITIONAL', terminal: false, reason: 'prior_blockers_unverified', repairAuthorized: true };
  }
  return out;
}

module.exports = { derivePlanConvergence, stopDecision, snapshot, resolveAnchor };
