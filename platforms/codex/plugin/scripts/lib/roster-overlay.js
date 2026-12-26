#!/usr/bin/env node
// roster-overlay.js - the one implementation of "roster + repo file" for review-loop-config.
//
//   node scripts/lib/roster-overlay.js --template <roster.md> --repo <repo-config.md> --out <effective.md>
//
// The template (project-config-template/review-loop-config.md) is the only roster. A repo file
// may hold seat fields only inside an override block: a declaration line
//   - override: <group> | until YYYY-MM-DD | <reason>
// plus the group's fields. The effective file takes, per group, the repo's whole group when it
// declared an override and the roster's whole group otherwise; non-seat knobs come from the repo
// when it writes them and from the roster otherwise.
//
// A group that does not qualify is IGNORED, never fatal (PM ruling): the whole group falls back to
// the roster and one stderr line names the file, the field names and the fix. No half group is ever
// mixed. Qualifying means: exactly one well-formed declaration (a group declared twice voids both),
// and a non-empty block carrying the group's whole required field set. Unqualified fields are
// ignored with a reason line, and the rest of the file still applies. At most 8 such lines per run.
//
// stdout: [{"group","until","reason","expired"}] (only the overrides that were actually applied; expired = until is
// before today's UTC date, a warning on stderr, never a refusal). Exit 0 ok, 3 only when the roster template or the
// repo file cannot be read, or on a usage error (exit 2). A date that does not exist such as 2026-02-31 is an
// ignored declaration, not a refusal. Node built-ins only. Parsing matches scripts/lib/resolve-config.sh: HTML
// comments are removed first, a field is `key: value` with an optional leading dash.
'use strict';

const fs = require('fs');
const path = require('path');
const { isChineseFamily } = require('./engine-spelling');
const { familyOfEngine } = require('./stage-write');

// Group membership of every seat field. Fields not matched here are non-seat knobs.
const GROUPS = [
  { name: 'reviewer', re: /^reviewer_(engine|effort|runner|endpoint|limitation|limitation_required|engine_low_risk|effort_low_risk|fallback_preference|fallback_preference_low_risk|on_engine_unavailable|cloud_fallback_rung)$/,
    required: ['reviewer_engine', 'reviewer_runner', 'reviewer_effort'] },
  { name: 'implementer', re: /^implementer_(engine|effort|runner|endpoint|ladder)$/,
    required: ['implementer_engine', 'implementer_runner', 'implementer_effort'] },
  { name: 'verification_author', re: /^verification_author_(present|engine|runner|effort|endpoint)$/,
    required: ['verification_author_present'] },
  { name: 'qc_panel', re: /^(qc_panel|qc_panel_runners|qc_panel_efforts|qc_panel_endpoints|min_panel_size|qc_panel_aggregation)$/,
    required: ['qc_panel', 'qc_panel_runners', 'qc_panel_efforts'] },
  { name: 'consult', re: /^consult_(engine|effort|runner|endpoint)$/, required: [] },
  { name: 'discuss', re: /^discuss_(engine|effort|runner|endpoint)$/, required: [] },
  { name: 'plan_deep_reviewer', re: /^plan_deep_reviewer_[a-z_]+$/, required: [] },
  { name: 'plan_reviewer', re: /^plan_reviewer_[a-z_]+$/, required: [] },
];

// Per-project pins the roster must never supply: the template documents them in a fenced example, and
// visibleLines does not skip fences, so without this a stub repo would inherit the example as a real pin.
const REPO_ONLY_KEYS = new Set(['brain_seat_identity_file']);

function groupOf(key) {
  for (const g of GROUPS) if (g.re.test(key)) return g.name;
  return null;
}

// The file with HTML comments (multi-line or inline) removed, split into lines.
function visibleLines(text) {
  return text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, '')).split('\n');
}

const FIELD_RE = /^\s*-?\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*?)\s*$/;
const OVERRIDE_RE = /^\s*-?\s*override\s*:\s*(.*?)\s*$/i;

// One stderr line per ignored group, at most this many per run.
const MAX_IGNORE_LINES = 8;

function parse(text) {
  const entries = [];
  const decls = [];
  for (const line of visibleLines(text)) {
    const o = OVERRIDE_RE.exec(line);
    if (o) { decls.push(o[1]); continue; }
    const m = FIELD_RE.exec(line);
    if (!m) continue;
    entries.push({ key: m[1].toLowerCase(), value: m[2], raw: line.replace(/\s+$/, '') });
  }
  return { entries, decls };
}

function fail(lines) {
  process.stderr.write(`${lines.join('\n')}\n`);
  process.exit(3);
}

// Names the group whenever the first part is a known group name, even when the rest is malformed, so a
// broken declaration can still be attributed to the group whose fields it was meant to cover.
function parseDecl(decl) {
  const parts = decl.split('|').map((s) => s.trim());
  const known = GROUPS.some((g) => g.name === parts[0]);
  const group = known ? parts[0] : null;
  if (parts.length < 3) return { group, error: 'needs three parts "<group> | until YYYY-MM-DD | <reason>"' };
  const until = /^until\s+(\d{4}-\d{2}-\d{2})$/.exec(parts[1]);
  const reason = parts.slice(2).join('|').trim();
  if (!known) return { group: null, error: `unknown group "${parts[0]}"` };
  if (!until) return { group, error: 'second part must be "until YYYY-MM-DD"' };
  // A date that does not exist (02-31, month 13) voids the declaration: rebuild it from the parsed parts and compare.
  const [y, mo, d] = until[1].split('-').map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.toISOString().slice(0, 10) !== until[1]) return { group, error: `date ${until[1]} does not exist` };
  if (!reason) return { group, error: 'reason is empty' };
  return { group, until: until[1], reason };
}

// Today as a UTC date. An override is expired only after its until day: the day itself still counts.
// ROSTER_OVERLAY_TODAY (YYYY-MM-DD) is a test-only clock seam; unset in production.
function utcToday() { return process.env.ROSTER_OVERLAY_TODAY || new Date().toISOString().slice(0, 10); }

// cn_models: deny (project knob, not a seat field): review/consult seats never land on a
// Chinese-family engine. Unknown families count as unusable. The implementer is exempt:
// this knob governs review and consultation only.
const CN_SEAT_GROUPS = ['reviewer', 'verification_author', 'consult', 'discuss', 'plan_reviewer', 'plan_deep_reviewer'];
function isCnEngine(engine) {
  if (!engine) return false;
  const fam = familyOfEngine(engine);
  return fam === 'unknown' || isChineseFamily(fam);
}
function fallbackByModel() {
  const map = new Map();
  try {
    const pace = JSON.parse(fs.readFileSync(path.join(__dirname, 'routing-table.json'), 'utf8')).pace || {};
    for (const r of (pace.fallback && pace.fallback.reviewer) || []) {
      const model = String((r && (r.model || r.engine)) || '').trim();
      if (model && r.runner && r.effort) map.set(model.toLowerCase(), { engine: model, runner: String(r.runner), effort: String(r.effort) });
    }
  } catch { /* no routing table: no replacement candidate is usable */ }
  return map;
}
const splitList = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
// Returns { text, notes } for the deny transform, or null when not deny.
function applyCnDeny(outText, cnEntry, notes) {
  const entries = parse(outText).entries;
  const byKey = new Map();
  for (const e of entries) if (!byKey.has(e.key)) byKey.set(e.key, e);
  const setVal = (key, val) => { if (byKey.has(key)) byKey.get(key).value = val; };
  // The effective config must spell the decision the shell reads back: normalize (or add) the key.
  if (byKey.has('cn_models')) setVal('cn_models', 'deny'); else entries.push({ key: 'cn_models', value: 'deny' });
  const getVal = (key) => (byKey.has(key) ? byKey.get(key).value : '');
  const log = (what, oldV, newV) => notes.push(`resolve-review-loop: cn_models=deny replaced ${what}: ${oldV} -> ${newV || 'none'}`);
  const byModel = fallbackByModel();
  const pref = splitList(getVal('reviewer_fallback_preference'));
  const pickReplacement = () => {
    for (const cand of pref) if (!isCnEngine(cand) && byModel.has(cand.toLowerCase())) return byModel.get(cand.toLowerCase());
    return null;
  };
  let reviewerReplacedTo = '';
  for (const g of CN_SEAT_GROUPS) {
    const oldEngine = getVal(`${g}_engine`);
    if (!isCnEngine(oldEngine)) continue;
    const repl = pickReplacement();
    if (repl) { setVal(`${g}_engine`, repl.engine); setVal(`${g}_runner`, repl.runner); setVal(`${g}_effort`, repl.effort); setVal(`${g}_endpoint`, ''); if (g === 'reviewer') reviewerReplacedTo = repl.engine; }
    else { setVal(`${g}_engine`, ''); setVal(`${g}_runner`, ''); setVal(`${g}_effort`, ''); setVal(`${g}_endpoint`, ''); if (g === 'verification_author') setVal('verification_author_present', 'false'); }
    log(g, oldEngine, repl ? repl.engine : '');
  }
  // A replacement that shares the cloud-fallback rung's family would be refused downstream;
  // move the rung to the next non-CN fallback of a different family instead.
  if (reviewerReplacedTo && getVal('reviewer_cloud_fallback_rung')) {
    const rungEngine = getVal('reviewer_cloud_fallback_rung').split('/')[0].trim();
    if (rungEngine && !isCnEngine(rungEngine) && familyOfEngine(rungEngine) === familyOfEngine(reviewerReplacedTo)) {
      const next = pref.slice(pref.indexOf(reviewerReplacedTo) + 1).find((c) => !isCnEngine(c) && familyOfEngine(c) !== familyOfEngine(reviewerReplacedTo) && byModel.has(c.toLowerCase()));
      const nr = next ? byModel.get(next.toLowerCase()) : null;
      const oldRung = getVal('reviewer_cloud_fallback_rung');
      setVal('reviewer_cloud_fallback_rung', nr ? `${nr.engine}/${nr.effort}@${nr.runner}` : '');
      log('reviewer_cloud_fallback_rung', oldRung, nr ? nr.engine : '');
    }
  }
  for (const key of ['reviewer_fallback_preference', 'reviewer_fallback_preference_low_risk']) {
    const kept = [];
    for (const item of splitList(getVal(key))) {
      if (isCnEngine(item)) log(key, item, ''); else kept.push(item);
    }
    setVal(key, kept.join(', '));
  }
  for (const key of ['reviewer_cloud_fallback_rung', 'cloud_fallback_rung']) {
    const rung = getVal(key);
    if (rung && isCnEngine(rung.split('/')[0].trim())) { setVal(key, ''); log(key, rung, ''); }
  }
  const panel = splitList(getVal('qc_panel'));
  const runners = splitList(getVal('qc_panel_runners')), efforts = splitList(getVal('qc_panel_efforts')), endpoints = splitList(getVal('qc_panel_endpoints'));
  const keepIdx = [];
  panel.forEach((engine, i) => { if (isCnEngine(engine)) log('qc_panel', engine, ''); else keepIdx.push(i); });
  if (keepIdx.length !== panel.length) {
    setVal('qc_panel', keepIdx.map((i) => panel[i]).join(', '));
    setVal('qc_panel_runners', keepIdx.map((i) => runners[i]).filter(Boolean).join(', '));
    setVal('qc_panel_efforts', keepIdx.map((i) => efforts[i]).filter(Boolean).join(', '));
    setVal('qc_panel_endpoints', keepIdx.map((i) => endpoints[i]).filter(Boolean).join(', '));
    const minRaw = getVal('min_panel_size');
    if (/^[0-9]+$/.test(minRaw) && Number(minRaw) > keepIdx.length) { setVal('min_panel_size', String(keepIdx.length)); log('min_panel_size', minRaw, String(keepIdx.length)); }
  }
  return entries.map((e) => (e.value ? `- ${e.key}: ${e.value}` : `- ${e.key}:`)).join('\n') + '\n';
}

function overlay(templateText, repoText, repoPath) {
  const file = repoPath || 'the repo review-loop config';
  const tpl = parse(templateText);
  const repo = parse(repoText);
  const shape = (g) => `- override: ${g} | until YYYY-MM-DD | <reason>`;
  // Field NAMES only, never values (the line goes to stderr and to review text).
  const names = (ks) => (ks.length ? ks.join(', ') : '(no fields)');
  const line = (ks, why, fix) => `resolve-review-loop: ignored ${names(ks)} in ${file}: ${why}; fix: ${fix}`;

  const decls = repo.decls.map(parseDecl);
  const countOf = new Map();
  for (const p of decls) if (p.group) countOf.set(p.group, (countOf.get(p.group) || 0) + 1);

  // Seat fields the repo file wrote, bucketed by group in order of first appearance.
  const byGroup = new Map();
  for (const e of repo.entries) {
    const g = groupOf(e.key);
    if (!g) continue;
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g).push(e.key);
  }

  const order = [];
  for (const p of decls) if (p.group && !order.includes(p.group)) order.push(p.group);
  for (const [g] of byGroup) if (!order.includes(g)) order.push(g);

  const applied = new Map();
  const ignored = [];
  // Group lines first: they name the fields to fix, so the 8-line budget is spent on those before the
  // bare "this declaration names no seat group" lines.
  for (const g of order) {
    const fields = byGroup.get(g) || [];
    const required = GROUPS.find((x) => x.name === g).required;
    const n = countOf.get(g) || 0;
    if (n > 1) {
      ignored.push(line(fields, `override for ${g} is declared ${n} times, so neither declaration counts and the roster's whole group is used`,
        `keep exactly one ${shape(g)} line above the group's whole field set`));
      continue;
    }
    if (!n) {
      ignored.push(line(fields, `seat fields outside an override block, so the roster's whole ${g} group is used`,
        `delete those lines to follow the roster, or put ${shape(g)} above the group's whole field set`));
      continue;
    }
    const p = decls.find((d) => d.group === g);
    if (p.error) {
      ignored.push(line(fields, `the override for ${g} does not count (${p.error}), so the roster's whole group is used`,
        `write ${shape(g)} with a real date and a reason`));
      continue;
    }
    // A group is all-or-nothing: an empty or incomplete block never mixes with the roster's fields.
    if (!fields.length) {
      ignored.push(line([], `the override for ${g} has no fields, so the roster's whole group is used`,
        `write the group's whole field set (${required.join(', ')}) under the declaration, or delete it`));
      continue;
    }
    const need = required.filter((k) => !fields.includes(k));
    if (need.length) {
      ignored.push(line(fields, `the override for ${g} is incomplete, missing: ${need.join(', ')}, so the roster's whole group is used`,
        `add ${need.join(', ')} to the block, or delete the whole block`));
      continue;
    }
    applied.set(g, { group: g, until: p.until, reason: p.reason, expired: p.until < utcToday() });
  }
  for (const p of decls) {
    if (p.group) continue;
    ignored.push(line([], `the override declaration names no seat group (${p.error}), so it does not count`,
      `declare a seat group instead (${GROUPS.map((g) => g.name).join(', ')})`));
  }

  const repoKeys = new Set(repo.entries.filter((e) => !groupOf(e.key)).map((e) => e.key));
  const out = [];
  for (const e of tpl.entries) {
    const g = groupOf(e.key);
    if (REPO_ONLY_KEYS.has(e.key)) continue;
    if (g) { if (!applied.has(g)) out.push(e.raw); continue; }
    if (!repoKeys.has(e.key)) out.push(e.raw);
  }
  for (const e of repo.entries) {
    const g = groupOf(e.key);
    if (g && !applied.has(g)) continue; // ignored: the group falls back to the roster, field for field
    out.push(e.raw);
  }
  const overrides = [...applied.values()];
  // TTL reminds, never blocks (operator rule): an expired override still applies; the patrol lane reads `expired`.
  const warnings = overrides.filter((o) => o.expired).map((o) => `override for ${o.group} expired on ${o.until} (${o.reason}); it still applies, renew or delete it`);
  let text = `${out.join('\n')}\n`;
  const cnNotes = [];
  const cnEntry = repo.entries.find((e) => e.key === 'cn_models') || tpl.entries.find((e) => e.key === 'cn_models');
  if (cnEntry) {
    const raw = cnEntry.value.trim();
    // `deny` is a normal setting: it applies silently (the seat-replacement notes below still print).
    // The reason line is only for values that are neither `allow` nor `deny` (empty, wrong case, typo).
    if (raw !== 'allow') { if (raw !== 'deny') cnNotes.unshift(`resolve-review-loop: cn_models=${raw} is not exactly "allow"; treated as deny (fail-closed: fewer seats, never a Chinese seat)`); const t = applyCnDeny(text, cnEntry, cnNotes); if (t) text = t; }
  }
  return { text, overrides, warnings, ignored: ignored.slice(0, MAX_IGNORE_LINES), cnNotes };
}

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i]] = argv[i + 1];
  if (!args['--template'] || !args['--repo'] || !args['--out']) {
    process.stderr.write('usage: roster-overlay.js --template <roster.md> --repo <repo-config.md> --out <effective.md>\n');
    process.exit(2);
  }
  let t;
  let r;
  try { t = fs.readFileSync(args['--template'], 'utf8'); } catch (e) { fail([`roster template unreadable: ${args['--template']}`]); }
  try { r = fs.readFileSync(args['--repo'], 'utf8'); } catch (e) { fail([`repo review-loop config unreadable: ${args['--repo']}`]); }
  const res = overlay(t, r, args['--repo']);
  fs.writeFileSync(args['--out'], res.text);
  for (const l of res.ignored) process.stderr.write(`${l}\n`);
  for (const w of res.warnings) process.stderr.write(`resolve-review-loop: ${w}\n`);
  for (const n of res.cnNotes || []) process.stderr.write(`${n}\n`);
  process.stdout.write(`${JSON.stringify(res.overrides)}\n`);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { overlay, parse, groupOf, GROUPS };
