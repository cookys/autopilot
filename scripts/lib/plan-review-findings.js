'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { planLocusKey } = require('./loop-convergence');

const DISPOSITIONS = new Set([
  'accepted_blocker',
  'accepted_nonblocking',
  'rejected',
  'duplicate',
  'deferred',
]);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const key of Object.keys(value).sort()) output[key] = canonical(value[key]);
  return output;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeText(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function fingerprintFinding(finding) {
  return sha256(JSON.stringify(canonical({
    rubric_id: finding.rubric_id || null,
    affected_surface: normalizeText(finding.affected_surface),
    claim: normalizeText(finding.claim),
    evidence_reference: normalizeText(finding.evidence_reference),
  })));
}

function isCandidateBlocker(raw, rubricIds) {
  const validRubric = typeof raw.rubric_id === 'string' && rubricIds.has(raw.rubric_id);
  return validRubric
    && raw.severity === 'blocking'
    && raw.class === 'decision-now'
    && raw.blocks_next_slice_or_immediate_integrity === true
    && raw.cannot_defer_to_spike === true;
}

/**
 * Merge duplicate classification conservatively: a valid blocker admission from
 * any seat must survive seat-order. Never let an earlier non-blocker report
 * suppress a later (or earlier) candidate_blocker for the same fingerprint.
 */
function mergeFindingClassification(existing, incoming) {
  if (!existing.failure_scenario && incoming.failure_scenario) existing.failure_scenario = incoming.failure_scenario;
  if ((!existing.section_anchor || !existing.locus_key) && incoming.section_anchor && incoming.locus_key) {
    existing.section_anchor = incoming.section_anchor;
    existing.locus_key = incoming.locus_key;
  } else if (!existing.section_anchor && incoming.section_anchor) {
    existing.section_anchor = incoming.section_anchor;
  }
  if (incoming.introduced_by_change === true) existing.introduced_by_change = true;
  if (!incoming.candidate_blocker) return;
  if (existing.candidate_blocker) return;
  existing.candidate_blocker = true;
  existing.rubric_mapped = true;
  existing.rubric_id = incoming.rubric_id;
  existing.class = incoming.class;
  existing.severity = incoming.severity;
  existing.blocks_next_slice_or_immediate_integrity = true;
  existing.cannot_defer_to_spike = true;
  // Prefer the blocker report's repair/evidence surfaces for depth-0 adjudication.
  if (incoming.evidence !== undefined) existing.evidence = incoming.evidence;
  if (incoming.repair !== undefined) existing.repair = incoming.repair;
  if (incoming.failure_scenario) existing.failure_scenario = incoming.failure_scenario;
}

function normalizeAndDedupeFindings(seatReviews, rubricIds) {
  const byFingerprint = new Map();
  for (const seatReview of seatReviews) {
    for (const raw of seatReview.findings) {
      const validRubric = typeof raw.rubric_id === 'string' && rubricIds.has(raw.rubric_id);
      const candidateBlocker = isCandidateBlocker(raw, rubricIds);
      const anchorUnresolved = raw.anchor_unresolved === true;
      const sectionAnchor = typeof raw.section_anchor === 'string' && raw.section_anchor.trim()
        ? raw.section_anchor.trim()
        : null;
      const rubricId = typeof raw.rubric_id === 'string' ? raw.rubric_id : null;
      const finding = {
        rubric_id: rubricId,
        class: typeof raw.class === 'string' ? raw.class : null,
        severity: raw.severity,
        affected_surface: raw.affected_surface,
        ...(sectionAnchor && !anchorUnresolved
          ? { section_anchor: sectionAnchor, locus_key: planLocusKey(rubricId, sectionAnchor) }
          : sectionAnchor
            ? { section_anchor: sectionAnchor }
            : {}),
        introduced_by_change: raw.introduced_by_change === true,
        claim: raw.claim,
        evidence: raw.evidence,
        evidence_reference: raw.evidence_reference,
        repair: raw.repair,
        failure_scenario: typeof raw.failure_scenario === 'string' ? raw.failure_scenario.trim() : '',
        blocks_next_slice_or_immediate_integrity:
          raw.blocks_next_slice_or_immediate_integrity === true,
        cannot_defer_to_spike: raw.cannot_defer_to_spike === true,
        rubric_mapped: validRubric,
        candidate_blocker: candidateBlocker,
        provenance: [{
          seat_id: seatReview.seat_id,
          runner: seatReview.runner,
          model: seatReview.model,
        }],
        duplicate_reports: [],
        disposition: null,
      };
      finding.fingerprint = fingerprintFinding(finding);
      const existing = byFingerprint.get(finding.fingerprint);
      if (existing) {
        existing.duplicate_reports.push({
          disposition: 'duplicate',
          seat_id: seatReview.seat_id,
          runner: seatReview.runner,
          model: seatReview.model,
        });
        existing.provenance.push(...finding.provenance);
        mergeFindingClassification(existing, finding);
      } else {
        byFingerprint.set(finding.fingerprint, finding);
      }
    }
  }
  return [...byFingerprint.values()];
}

function loadDispositionFile(filePath, expected) {
  if (!filePath) return null;
  let value;
  try {
    value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new TypeError(`disposition file is unreadable: ${error.message}`);
  }
  const keys = new Set(['schema_version', 'logical_plan_id', 'generation', 'findings']);
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => !keys.has(key))
      || value.schema_version !== 1
      || value.logical_plan_id !== expected.logicalPlanId
      || value.generation !== expected.generation
      || !Array.isArray(value.findings)) {
    throw new TypeError('disposition file identity or shape is invalid');
  }
  const decisions = new Map();
  for (const decision of value.findings) {
    if (!decision || typeof decision !== 'object' || Array.isArray(decision)
        || typeof decision.fingerprint !== 'string'
        || !/^[0-9a-f]{64}$/.test(decision.fingerprint)
        || !DISPOSITIONS.has(decision.disposition)
        || typeof decision.rationale !== 'string'
        || decision.rationale.trim() === ''
        || decisions.has(decision.fingerprint)) {
      throw new TypeError('disposition file contains an invalid or duplicate decision');
    }
    decisions.set(decision.fingerprint, {
      disposition: decision.disposition,
      rationale: decision.rationale.trim(),
    });
  }
  return decisions;
}

function applyDispositions(findings, decisions, options = {}) {
  for (const finding of findings) {
    let decision = decisions ? decisions.get(finding.fingerprint) : null;
    if (!decision && options.legacyAutoAdmit === true) {
      decision = {
        disposition: finding.candidate_blocker
          ? 'accepted_blocker'
          : finding.rubric_mapped
            ? 'accepted_nonblocking'
            : 'rejected',
        rationale: 'legacy compatibility translation',
      };
    }
    if (!decision) continue;
    if (decision.disposition === 'accepted_blocker' && !finding.candidate_blocker) {
      throw new TypeError(
        `finding ${finding.fingerprint} cannot be accepted_blocker without frozen-rubric admission`,
      );
    }
    finding.disposition = decision.disposition;
    finding.disposition_rationale = decision.rationale;
  }
  if (decisions) {
    for (const fingerprint of decisions.keys()) {
      if (!findings.some((finding) => finding.fingerprint === fingerprint)) {
        throw new TypeError(`disposition references unknown finding ${fingerprint}`);
      }
    }
  }
  return findings;
}

/**
 * Blocker candidates that still lack a depth-0 disposition after applyDispositions.
 * Generation 2 is authorized only when this set is empty and at least one candidate
 * was accepted_blocker. A fully dispositioned set with zero accepts is terminal
 * CONDITIONAL — not depth_0_adjudication_required.
 */
function unresolvedCandidateFingerprints(findings) {
  return findings
    .filter((finding) => finding.candidate_blocker && finding.disposition == null)
    .map((finding) => finding.fingerprint);
}

/**
 * Generation 2 only, AFTER admission (the frozen rubric and its digest are untouched): a blocker
 * candidate that names no concrete reachable scenario (input or state -> wrong result) becomes a
 * note. Failure it prevents: a cap-generation finding with no way to happen costing the PM an
 * adjudication. Generation 1 never calls this. Provenance records why.
 */
function demoteNoReachableScenario(findings, generation, policyVersion = 1) {
  if (policyVersion === 2 ? generation < 2 : generation !== 2) return findings;
  for (const finding of findings) {
    if (!finding.candidate_blocker) continue;
    if (typeof finding.failure_scenario === 'string' && finding.failure_scenario.trim() !== '') continue;
    finding.candidate_blocker = false;
    finding.disposition = 'accepted_nonblocking';
    finding.disposition_rationale = 'no_reachable_scenario';
    finding.disposition_reason = 'no_reachable_scenario';
    finding.provenance.push({ policy: 'generation_2_demotion', reason: 'no_reachable_scenario' });
  }
  return findings;
}

/**
 * Bind seat section_anchor values to the plan's computed anchors.
 * A missing anchor is filled only when the plan has exactly one heading section
 * (legacy seat payloads). Any other missing or unknown anchor is invalid: the
 * caller retries the seat once, then records the full finding in dropped; a
 * blocking finding is also retained as an unresolved-locus finding so
 * plan-convergence tracks it under unresolved:<fp> and never converges silently.
 */
function bindSectionAnchors(findings, anchors, attempt, maxAttempts, rubricIds = null) {
  const allowed = new Set(anchors);
  const headings = anchors.filter((anchor) => anchor !== 'preamble');
  const dropped = [];
  const kept = [];
  let retry = false;
  for (const finding of findings) {
    let anchor = typeof finding.section_anchor === 'string' ? finding.section_anchor.trim() : '';
    if (!anchor && headings.length === 1) anchor = headings[0];
    if (!anchor || !allowed.has(anchor)) {
      if (attempt < maxAttempts) retry = true;
      else {
        dropped.push({
          ...finding,
          section_anchor: anchor || null,
          ...(rubricIds ? { candidate_blocker: isCandidateBlocker(finding, rubricIds) } : {}),
          reason: 'invalid_section_anchor',
        });
        if (finding.severity === 'blocking') {
          const unresolved = {
            ...finding,
            section_anchor: anchor || null,
            anchor_unresolved: true,
          };
          delete unresolved.locus_key;
          kept.push(unresolved);
        }
      }
      continue;
    }
    const next = { ...finding, section_anchor: anchor };
    next.locus_key = planLocusKey(next.rubric_id, anchor);
    kept.push(next);
  }
  return { findings: retry ? findings : kept, dropped: retry ? [] : dropped, retry };
}

function backlogCandidates(findings) {
  return findings
    .filter((finding) => (
      ['accepted_nonblocking', 'deferred', 'rejected'].includes(finding.disposition)
      || (finding.disposition === null && !finding.candidate_blocker)
      || !finding.rubric_mapped
    ))
    .map((finding) => ({
      fingerprint: finding.fingerprint,
      rubric_id: finding.rubric_id,
      affected_surface: finding.affected_surface,
      claim: finding.claim,
      evidence_reference: finding.evidence_reference,
      disposition: finding.disposition,
    }));
}

module.exports = {
  DISPOSITIONS,
  applyDispositions,
  backlogCandidates,
  bindSectionAnchors,
  demoteNoReachableScenario,
  fingerprintFinding,
  loadDispositionFile,
  normalizeAndDedupeFindings,
  unresolvedCandidateFingerprints,
};
