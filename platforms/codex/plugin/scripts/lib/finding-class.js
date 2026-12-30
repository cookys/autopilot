#!/usr/bin/env node
'use strict';

// Finding-class normaliser and the two gates that use it:
// a review finding must name its class and every site; a later round that
// brings the same class back means the previous round was incomplete.

function normalizeClass(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function sameClass(a, b) {
  const left = normalizeClass(a);
  const right = normalizeClass(b);
  return left.length > 0 && left === right;
}

function isPathLine(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.includes(':');
}

function findingList(doc) {
  if (Array.isArray(doc)) return doc;
  if (doc && typeof doc === 'object' && Array.isArray(doc.findings)) return doc.findings;
  if (doc && typeof doc === 'object' && Array.isArray(doc.findings_list)) return doc.findings_list;
  return null;
}

// Review-seat findings_list items are strings. A JSON object string is parsed;
// class-contract text is parsed as a block. Other values pass through.
function coerceFindingItem(item) {
  if (typeof item !== 'string') return item;
  const trimmed = item.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return attachScenarioFromText(parsed, typeof parsed.text === 'string' ? parsed.text : item);
      }
    } catch (_err) {
      // A brace that is not JSON stays class-contract text.
    }
  }
  return parseClassBlock(item);
}

// Parse failure_scenario= / failure_scenario: / 失敗情境： from finding text.
// Returns { present, value }. present is true only when a marker is found;
// an empty value after the marker is unreachable, not missing.
function parseScenarioMarker(text) {
  if (typeof text !== 'string' || text.length === 0) return { present: false, value: '' };
  const match = /(?:^|\n)[ \t]*(?:failure_scenario|失敗情境)[ \t]*[:=：][ \t]*([^\n]*)/i.exec(text);
  if (!match) return { present: false, value: '' };
  return { present: true, value: match[1].trim() };
}

function attachScenarioFromText(finding, text) {
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) return finding;
  if (Object.prototype.hasOwnProperty.call(finding, 'failure_scenario')) return finding;
  const parsed = parseScenarioMarker(text);
  if (!parsed.present) return finding;
  return { ...finding, failure_scenario: parsed.value };
}

// Returns { ok:true, findings } or { ok:false, reason }.
// A document that is not a findings JSON object/array is not this check (ok, findings empty
// only when the caller already decided it is review JSON).
// `opts.generationAtCap` (optional, default false): the admission caller passes true when the
// finding is admitted at or past the code-loop cap, the only point at which a coverage class is
// demoted (review astra D0R: demoting coverage early weakens the first-round gate). The
// no-reachable-scenario demotion runs at every admission regardless.
function validateReview(doc, opts = {}) {
  const list = findingList(doc);
  if (!list) {
    return { ok: false, reason: 'invalid review: findings JSON is missing a findings array' };
  }
  const findings = [];
  for (let i = 0; i < list.length; i += 1) {
    const finding = coerceFindingItem(list[i]);
    if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
      return { ok: false, reason: `invalid review: finding ${i} is not an object` };
    }
    const klass = normalizeClass(finding.class);
    if (!klass) {
      return { ok: false, reason: 'invalid review: finding lacks class' };
    }
    if (!Array.isArray(finding.class_sites) || finding.class_sites.length === 0
      || finding.class_sites.some((site) => !isPathLine(site))) {
      return { ok: false, reason: 'invalid review: finding has empty class_sites' };
    }
    // Rule 1 (review convergence guards): the demotion runs at admission, so every consumer of a
    // validated review (collect, finalize via the snapshot, fix-round, classesOf) sees the note
    // instead of an unattached blocker, and the fix-round class_scan gate never asks for a class
    // that was demoted away.
    findings.push(demoteNoScenario(attachScenarioFromText({
      ...finding,
      class: klass,
      class_sites: finding.class_sites.map((site) => site.trim()),
    }, typeof finding.text === 'string' ? finding.text : ''), { generationAtCap: opts.generationAtCap === true }).finding);
  }
  return { ok: true, findings };
}

function isPlaceholderLine(line) {
  const lower = line.toLowerCase();
  return lower === 'none' || lower === 'n/a' || lower === 'no findings';
}

function isJsonLine(line) {
  return line.startsWith('{') || line.startsWith('[');
}

// Emoji is not a word character, so \b never sits between a glyph and the
// following space or end of line. Words stay on \b. Both shapes are findings.
const SEVERITY_HEADER = /^(?:[-*#>\s\d.)]*)(?:(?:🔴|🟠|🟡|🔵)(?:\s|$)|(?:Critical|Major|Minor|Suggestion)\b)/i;

// A bracketed-id severity header is a finding under the class contract. The
// header is an emoji, an English word (Critical/Major/Minor/Suggestion), or a
// Chinese word (嚴重/主要/次要/建議), any optionally bolded (**word**), with an
// optional emoji in front of the word, each followed by a bracketed id. Colon
// prose such as "Critical: ..." has no bracketed id and stays on the legacy
// line parser.
const SEVERITY_FINDING = /^(?:[-*#>\s\d.)]*)(?:(?:🔴|🟠|🟡|🔵)(?:[ \t]*(?:(?:\*\*)?(?:Critical|Major|Minor|Suggestion|嚴重|主要|次要|建議)(?:\*\*)?))?|(?:(?:\*\*)?(?:Critical|Major|Minor|Suggestion|嚴重|主要|次要|建議)(?:\*\*)?))[ \t]*\[/i;

function demandsClass(text) {
  if (/MUST-FIX/i.test(text) || /class_sites/i.test(text) || /"class"/.test(text) || /^\s*class\s*[:=]/im.test(text)) {
    return true;
  }
  return text.split(/\r?\n/).some((line) => SEVERITY_FINDING.test(line.trim()));
}

const EMOJI_SEVERITY = { '🔴': 'Critical', '🟠': 'Major', '🟡': 'Minor', '🔵': 'Suggestion' };

function severityOf(block) {
  const header = block.split(/\r?\n/).map((line) => line.trim()).find((line) => SEVERITY_HEADER.test(line));
  if (!header) return 'Major';
  const emoji = /🔴|🟠|🟡|🔵/.exec(header);
  if (emoji) return EMOJI_SEVERITY[emoji[0]];
  const word = /Critical|Major|Minor|Suggestion/i.exec(header);
  if (!word) return 'Major';
  const lower = word[0].toLowerCase();
  if (lower === 'critical') return 'Critical';
  if (lower === 'minor') return 'Minor';
  if (lower === 'suggestion') return 'Suggestion';
  return 'Major';
}

// Leading JSON array, scanning past ']' inside quoted strings/escapes.
function extractJsonArray(raw) {
  if (!raw.startsWith('[')) return null;
  let inString = false;
  let escaped = false;
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === ']') {
      return raw.slice(0, i + 1);
    }
  }
  return null;
}

// Last inline `class: value` match in text (for when no line-start field).
function lastInlineClass(text) {
  const re = /(?:^|[;\s])class\s*[:=]\s*([^\n;]+)/gi;
  let match;
  let last = null;
  while ((match = re.exec(text)) !== null) last = match;
  return last;
}

function parseClassBlock(block) {
  // class / class_sites may sit inline after prose on the same line
  // ("... prose. class: x; class_sites: [...]; failure_scenario: ..."),
  // not only at line start.
  // Prefer a standalone class field at line start; only fall back to an
  // inline one so prose mentioning "class:" cannot shadow the real field.
  // When class_sites is present, only search before it, taking the last
  // match there: the real field sits immediately before class_sites.
  const sitesMatch = /class_sites\s*[:=]\s*([^\n]+)/i.exec(block);
  const classScope = sitesMatch ? block.slice(0, sitesMatch.index) : block;
  const classMatch = /(?:^|\n)\s*class\s*[:=]\s*([^\n;]+)/i.exec(classScope)
    || lastInlineClass(classScope);
  let sites = [];
  if (sitesMatch) {
    const rawSites = sitesMatch[1].trim();
    const arrayText = extractJsonArray(rawSites);
    if (arrayText !== null) {
      try {
        const parsed = JSON.parse(arrayText);
        sites = Array.isArray(parsed) ? parsed : [];
      } catch (_err) {
        sites = [];
      }
    } else if (rawSites.startsWith('[')) {
      sites = [];
    } else {
      sites = rawSites.split(/[\s,]+/).filter(Boolean);
    }
  }
  const klass = classMatch ? normalizeClass(classMatch[1].replace(/["'].*$/, '').trim()) : '';
  const parsed = {
    class: klass,
    class_sites: sites.map((site) => (typeof site === 'string' ? site.trim() : site)),
    text: block.trim(),
    severity: severityOf(block),
  };
  return attachScenarioFromText(parsed, block);
}

function blockComplete(parsed) {
  return Boolean(parsed.class)
    && Array.isArray(parsed.class_sites)
    && parsed.class_sites.length > 0
    && parsed.class_sites.every((site) => isPathLine(site));
}

// null when any block lacks class or class_sites. Otherwise the finding list.
// `opts.generationAtCap` gates the coverage demotion exactly as validateReview's does.
function plainClassFindings(raw, opts = {}) {
  const lines = raw.split(/\r?\n/);
  const blocks = [];
  let current = [];
  for (const line of lines) {
    if (SEVERITY_HEADER.test(line.trim()) && current.some((part) => part.trim().length > 0)) {
      blocks.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current.join('\n'));
  const findings = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    const parsed = parseClassBlock(block);
    if (!blockComplete(parsed)) return null;
    findings.push(demoteNoScenario(parsed, { generationAtCap: opts.generationAtCap === true }).finding);
  }
  return findings.length > 0 ? findings : null;
}

// Text from a review block. JSON findings are schema-checked. Plain text that
// uses the class contract is schema-checked the same way. A mix of JSON and
// unstructured text is invalid, so a JSON line cannot drop the rest.
function validateReviewText(text, opts = {}) {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw || isPlaceholderLine(raw)) {
    return { ok: true, json: false, findings: [] };
  }
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  const jsonLines = lines.filter((line) => isJsonLine(line));
  const otherLines = lines.filter((line) => !isJsonLine(line) && !isPlaceholderLine(line));
  if (jsonLines.length === 0) {
    if (!demandsClass(raw)) return { ok: true, json: false, findings: [] };
    const findings = plainClassFindings(raw, opts);
    if (!findings) return { ok: false, json: true, reason: 'invalid review: finding lacks class' };
    return { ok: true, json: true, findings };
  }
  const collected = [];
  for (const line of jsonLines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (_err) {
      return { ok: false, json: true, reason: 'invalid review: finding JSON did not parse' };
    }
    const list = findingList(parsed);
    const asFindings = list || (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && (Object.prototype.hasOwnProperty.call(parsed, 'class') || Object.prototype.hasOwnProperty.call(parsed, 'class_sites'))
      ? [parsed]
      : null);
    if (!asFindings) {
      return { ok: false, json: true, reason: 'invalid review: finding JSON has no findings' };
    }
    const checked = validateReview(asFindings, opts);
    if (!checked.ok) return { ok: false, json: true, reason: checked.reason };
    collected.push(...checked.findings);
  }
  if (otherLines.length > 0) {
    const otherText = otherLines.join('\n');
    const extra = plainClassFindings(otherText, opts);
    if (!extra) {
      return { ok: false, json: true, reason: 'invalid review: mixed JSON and unstructured findings' };
    }
    collected.push(...extra);
  }
  return { ok: true, json: true, findings: collected };
}

function classesOf(doc) {
  const checked = Array.isArray(doc) || (doc && Array.isArray(doc.findings))
    ? validateReview(doc)
    : { ok: false };
  if (checked.ok) return [...new Set(checked.findings.map((f) => f.class))];
  const list = findingList(doc) || [];
  const out = [];
  for (const finding of list) {
    const klass = finding && normalizeClass(finding.class);
    if (klass && !out.includes(klass)) out.push(klass);
  }
  return out;
}

// A site is path:line plus a nonempty covering test, in every table shape.
function siteRecordOk(site) {
  if (typeof site === 'string') {
    const parts = site.trim().split(/\s+/);
    return parts.length >= 2 && isPathLine(parts[0]) && parts.slice(1).join(' ').trim().length > 0;
  }
  if (!site || typeof site !== 'object' || Array.isArray(site)) return false;
  const loc = typeof site.site === 'string' ? site.site : site.path;
  return isPathLine(loc) && typeof site.test === 'string' && site.test.trim().length > 0;
}

function sitesOk(sites) {
  return Array.isArray(sites) && sites.length > 0 && sites.every((site) => siteRecordOk(site));
}

function scanCovers(report, klass) {
  if (!report || typeof report !== 'object') return false;
  const scan = report.class_scan;
  const want = normalizeClass(klass);
  if (!want) return false;
  if (Array.isArray(scan)) {
    return scan.some((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
      if (!sameClass(row.class, want)) return false;
      const sites = Array.isArray(row.sites) ? row.sites : row.class_sites;
      return sitesOk(sites);
    });
  }
  if (scan && typeof scan === 'object' && !Array.isArray(scan)) {
    const key = Object.keys(scan).find((name) => sameClass(name, want));
    if (!key) return false;
    return sitesOk(scan[key]);
  }
  return false;
}

// First given class whose report has no class_scan row. null when every class is covered.
function missingClassScan(report, classes) {
  for (const klass of classes) {
    const norm = normalizeClass(klass);
    if (!norm) continue;
    if (!scanCovers(report, norm)) return norm;
  }
  return null;
}

// First class present in both rounds, normalised. null when round 2 is a different class.
function repeatedClass(previous, next) {
  const prior = new Set(classesOf(previous));
  for (const klass of classesOf(next)) {
    if (prior.has(klass)) return klass;
  }
  return null;
}

function escalateTarget(currentEngine, ladder) {
  const current = String(currentEngine || '').split(',').map((s) => s.trim()).filter(Boolean);
  const rungs = (Array.isArray(ladder) ? ladder : String(ladder || '').split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);
  const next = rungs.find((rung) => !current.includes(rung));
  return next || 'lane-seat';
}

// Rule 1 (review convergence guards) + depth0-R (PM ruling 01M9SS39Q6 item 3): a blocking severity
// (Critical/Major) finding counts as a blocker only when it carries an attachable failure scenario
// AND is not a test/coverage-shaped class. A finding whose failure_scenario field is present and
// judged unreachable (empty or whitespace) is demoted to a note: severity "Minor", with the
// existing demotion vocabulary recorded (no_reachable_scenario / coverage_class), so it never
// enters a fix round. A missing field is not evidence of unreachability: the original severity
// stays, scenario_missing is marked, and the chair judges. The plan loop still demotes an empty
// scenario after normalize fills the field (scripts/lib/plan-review-findings.js).
// review astra D0R: the COVERAGE branch is gated on the generation cap (demotionDecision
// `generationAtCap`) — below the cap a coverage-shaped finding with a written scenario stays
// blocking; demoting it at admission weakened the first-round gate.
function isBlockingSeverity(severity) {
  return severity === 'Critical' || severity === 'Major';
}

// The failure scenario is its own field on a finding object. Review-seat
// findings_list items are often strings, so the same field is also parsed from
// the text markers failure_scenario= / failure_scenario: / 失敗情境：. Unmarked
// prose in the claim text is not the field.
function scenarioFieldPresent(finding) {
  return Boolean(finding && typeof finding === 'object'
    && Object.prototype.hasOwnProperty.call(finding, 'failure_scenario'));
}

function failureScenarioAttached(finding) {
  if (!finding || typeof finding !== 'object') return false;
  return typeof finding.failure_scenario === 'string' && finding.failure_scenario.trim() !== '';
}

// Present and judged unreachable: the seat filled the field, and the value is empty, whitespace,
// or not a usable string. A missing key is not this case.
function failureScenarioUnreachable(finding) {
  return scenarioFieldPresent(finding) && !failureScenarioAttached(finding);
}

// depth0-R (PM ruling 01M9SS39Q6 item 3): a finding whose class is test/coverage-shaped is a
// coverage note, never a product defect — from the generation cap on it is auto-demoted like a
// finding with no reachable scenario. The class vocabulary is normalised (case, space/underscore,
// dashes) so "test_coverage", "Test Coverage" and "negative control" all match. The match is on
// COMPLETE normalized terms or recognized class patterns, never an unanchored substring: the old
// substring form matched "latest-version" (the "test" inside "latest"), silently demoting a
// reachable product defect (review astra D0R). A term matches only as a whole dash-space token
// ("test", "coverage"), and the multiword patterns ("negative-control", "negative control")
// match only as the whole phrase.
const COVERAGE_TERMS = new Set(['test', 'coverage']);
// normalizeClass collapses spaces and underscores to dashes, so every spelling of the
// multiword pattern normalises to this one form.
const COVERAGE_PHRASES = new Set(['negative-control']);

function isCoverageClass(klass) {
  const norm = normalizeClass(klass);
  if (!norm) return false;
  if (COVERAGE_PHRASES.has(norm)) return true;
  return norm.split(/[-\s]+/).some((term) => COVERAGE_TERMS.has(term));
}

// The single demotion precedence rule, shared by every path that decides whether a blocking
// finding becomes a note (admission in finding-class/hetero-review-loop, the convergence
// arithmetic in loop-convergence, the cap judgment in hetero-review-loop finalize): a coverage
// class is checked FIRST, then a missing reachable scenario. Both paths must return the same
// reason for the same finding — an input that is both coverage-shaped and scenario-less is
// coverage_class, never two conflicting reasons (review astra D0R demotion-reason-drift).
//
// A caller that already holds an ADMISSION-STAMPED finding (demoted_to_note from an earlier
// admission, e.g. hetero-review-loop's cap judgment re-judging a stamped note at the cap) must
// re-run this rule with the cap gate: the stamp can predate the cap, and at the cap coverage
// precedence outranks the stamped no_reachable_scenario reason — convergence assigns
// coverage_class to the same input, so the two paths must agree (review astra D0R
// cap-stamp-precedence). The demoteNoScenario result carries the recomputed reason in
// demotion_reason and keeps the stamped severity.
//
// The coverage branch is gated on the configured cap: it demotes ONLY when the caller records
// that the finding is admitted at or past the cap (`opts.generationAtCap === true`). The
// convergence arithmetic records that boundary as `opts.atGenerationFloor === true` (its
// generation >= 2 check), so both paths gate on the cap and never demote coverage early.
// `opts.blockingSeverity` lets a caller whose findings carry a boolean blocking marker (the
// convergence arithmetic's severity: 'blocking') route through the SAME precedence rule; the
// default is the four-level vocabulary check.
function demotionDecision(finding, opts = {}) {
  const blocking = typeof opts.blockingSeverity === 'function'
    ? Boolean(opts.blockingSeverity(finding))
    : isBlockingSeverity(finding && finding.severity);
  if (!finding || !blocking) {
    return { demoted: false, reason: null };
  }
  const coverage = isCoverageClass(finding.class)
    && (opts.generationAtCap === true || opts.atGenerationFloor === true);
  // Only an explicitly filled unreachable scenario demotes. A missing field is scenario_missing:
  // keep the original severity and leave the judgment to the chair.
  const noScenario = failureScenarioUnreachable(finding);
  if (!coverage && !noScenario) {
    return {
      demoted: false,
      reason: null,
      scenario_missing: blocking && !scenarioFieldPresent(finding),
    };
  }
  return { demoted: true, reason: coverage ? 'coverage_class' : 'no_reachable_scenario' };
}

// Returns { finding, demoted }: the input object, or the same finding at severity "Minor" with
// demoted_to_note / demotion_reason fields per demotionDecision's precedence. `opts` (see
// demotionDecision) carries generationAtCap / atGenerationFloor for the coverage gate.
function demoteNoScenario(finding, opts = {}) {
  const decision = demotionDecision(finding, opts);
  if (!decision.demoted) {
    if (decision.scenario_missing) {
      return { finding: { ...finding, scenario_missing: true }, demoted: false };
    }
    return { finding, demoted: false };
  }
  return {
    finding: {
      ...finding,
      severity: 'Minor',
      demoted_to_note: true,
      demotion_reason: decision.reason,
    },
    demoted: true,
  };
}

function readJson(filePath, fs) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function jsonFindingItems(parsed) {
  if (Array.isArray(parsed)) {
    const out = [];
    for (const el of parsed) {
      if (Array.isArray(el)) out.push(...jsonFindingItems(el));
      else if (el && typeof el === 'object') out.push(JSON.stringify(el));
      else out.push(typeof el === 'string' ? el : JSON.stringify(el));
    }
    return out;
  }
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.findings)) return jsonFindingItems(parsed.findings);
    return [JSON.stringify(parsed)];
  }
  return null;
}

function tryWholeJson(text) {
  const trimmed = text.trim();
  if (!isJsonLine(trimmed)) return null;
  try {
    return jsonFindingItems(JSON.parse(trimmed));
  } catch (_err) {
    return null;
  }
}

// A new finding starts at column 0: a bullet, a numbered marker, or a
// severity header. Indented lines are continuations. SEVERITY_HEADER allows
// a leading marker prefix, so test the raw line, not a trimmed copy.
function isTopLevelItemStart(line) {
  if (/^\s/.test(line)) return false;
  if (/^[-*+]\s+\S/.test(line)) return true;
  if (/^\d+[.)]\s+\S/.test(line)) return true;
  return SEVERITY_HEADER.test(line);
}

// Once a finding has a severity header, a following unindented bullet is
// detail of that finding. A bullet that is itself a severity header (the
// header pattern allows a leading marker) still starts the next finding.
// Output with no severity header keeps the bullet-splits-findings rule.
function isSeverityDetailBullet(line, severityOpen) {
  return severityOpen && /^[-*+]\s+\S/.test(line) && !SEVERITY_HEADER.test(line);
}

function fenceChar(line) {
  const mark = /^(`{3,}|~{3,})/.exec(line.trim());
  return mark ? mark[1][0] : null;
}

// One string per finding. Placeholder text is an empty list. A JSON object or
// array is one JSON.stringify per object (an array expands). Prose with no
// marker is one item. Joining non-JSON items with newlines reproduces the input.
function splitFindingsList(text) {
  if (typeof text !== 'string') return [];
  if (!text.trim() || isPlaceholderLine(text.trim())) return [];
  const whole = tryWholeJson(text);
  if (whole) return whole;

  const lines = text.split(/\r?\n/);
  const items = [];
  let current = [];
  let fence = null;
  let severityOpen = false;
  const hasText = (parts) => parts.some((part) => part.trim().length > 0);
  const flush = () => {
    if (current.length === 0) return;
    items.push(current.join('\n'));
    current = [];
    severityOpen = false;
  };
  for (const line of lines) {
    if (fence) {
      current.push(line);
      if (fenceChar(line) === fence) fence = null;
      continue;
    }
    const opened = fenceChar(line);
    if (opened) {
      current.push(line);
      fence = opened;
      continue;
    }
    if (!/^\s/.test(line) && isJsonLine(line.trim())) {
      try {
        const pieces = jsonFindingItems(JSON.parse(line.trim()));
        if (pieces) {
          if (hasText(current)) flush();
          else if (current.length > 0) {
            pieces[0] = `${current.join('\n')}\n${pieces[0]}`;
            current = [];
          }
          items.push(...pieces);
          continue;
        }
      } catch (_err) {
        // A brace that is not JSON stays in the prose item.
      }
    }
    if (isTopLevelItemStart(line) && hasText(current) && !isSeverityDetailBullet(line, severityOpen)) flush();
    current.push(line);
    if (!/^\s/.test(line) && SEVERITY_HEADER.test(line)) severityOpen = true;
  }
  flush();
  return items.length > 0 ? items : [text];
}

function main(argv) {
  const fs = require('fs');
  const cmd = argv[2];
  if (cmd === 'split-findings') {
    const text = argv[3] ? fs.readFileSync(argv[3], 'utf8') : fs.readFileSync(0, 'utf8');
    process.stdout.write(`${JSON.stringify(splitFindingsList(text))}\n`);
    process.exit(0);
  }
  if (cmd === 'validate-review-text') {
    const text = argv[3] ? fs.readFileSync(argv[3], 'utf8') : fs.readFileSync(0, 'utf8');
    const result = validateReviewText(text);
    if (!result.ok) {
      process.stderr.write(`${result.reason}\n`);
      process.exit(1);
    }
    process.exit(0);
  }
  if (cmd === 'validate-review') {
    const doc = readJson(argv[3], fs);
    const result = validateReview(doc);
    if (!result.ok) {
      process.stderr.write(`${result.reason}\n`);
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify({ ok: true, classes: result.findings.map((f) => f.class) })}\n`);
    process.exit(0);
  }
  process.stderr.write('usage: finding-class.js validate-review <file> | validate-review-text [file] | split-findings [file]\n');
  process.exit(2);
}

module.exports = {
  normalizeClass,
  sameClass,
  validateReview,
  validateReviewText,
  splitFindingsList,
  demandsClass,
  classesOf,
  missingClassScan,
  repeatedClass,
  escalateTarget,
  isBlockingSeverity,
  failureScenarioAttached,
  failureScenarioUnreachable,
  scenarioFieldPresent,
  isCoverageClass,
  demotionDecision,
  demoteNoScenario,
};

if (require.main === module) main(process.argv);
