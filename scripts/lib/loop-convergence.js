'use strict';

// Shared convergence arithmetic (plan loop, code loop, checker). Built-ins only.
// Spec: project/plans/2026-12-06-loop-convergence.md rules 1-7, D1-D10.

const crypto = require('crypto');

const POLICY_VERSION = 2;
const CAP = 5;
const HANDOFF_REASONS = ['refutation_fails', 'prior_checks_unanswered', 'plan_growth_hard_stop'];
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
    const scenario = String(finding.failure_scenario || '');
    const acceptedId = acceptedAt.get(finding.locus_key);
    if (acceptedId !== undefined) {
      return { ...finding, class: 're_raised', reason: 'accepted_blocker_re_raised', joins: acceptedId };
    }
    if (generation >= 2 && finding.severity === 'blocking' && scenario.trim() === '') {
      return { ...finding, class: 'demoted', reason: 'no_reachable_scenario' };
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

function evaluatePriorChecks({ priorBlockers, results, digestUnchanged, reRaisedIds = [] }) {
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
    if (blocker.kind !== 'accepted' && blocker.kind !== 'refuted') {
      throw new TypeError(`blocker ${blocker.id} kind ${blocker.kind} has no status pair`);
    }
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

function computeOutcome({ generation, openHistory, handoffReason = null }) {
  if (!Number.isInteger(generation) || generation < 1 || generation > CAP) {
    throw new RangeError(`generation ${generation} is outside 1..${CAP}`);
  }
  if (handoffReason != null && !HANDOFF_REASONS.includes(handoffReason)) {
    throw new RangeError(`unknown handoffReason ${handoffReason}`);
  }
  if (!Array.isArray(openHistory) || openHistory.length < generation) {
    throw new RangeError(`openHistory must cover generations 1..${generation}`);
  }
  const openG = openHistory[generation - 1];
  if (openG === 0 && !handoffReason) return 'converged';
  if (handoffReason || (generation >= CAP && openG > 0)) return 'cap';
  if (generation >= 3 && openG >= openHistory[generation - 2]) return 'diverging';
  return 'continue';
}

module.exports = {
  POLICY_VERSION,
  CAP,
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
