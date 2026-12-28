'use strict';
/**
 * handoff-note-validate: schema, placeholder blacklist, reference and delta rules for the model section of a
 * seat handoff (plan docs/plans/2026-12-01-seat-handoff-files.md, P2), plus the render/parse pair and the Stop-gate
 * status check. Pure functions except gateStatus (reads the seat store). Node built-ins only.
 *
 * Note shape: { intent?: string, next_steps: [{kind:'act'|'wait', text, ref?, who?}], decisions: [{text, ref}],
 *               traps: [string], open_questions: [string], landing?: [string] }
 *               -- intent is required for role pm (20-240 chars).
 * landing rows (optional): `<path>@<sha>` | `task:<26-char Crockford id>` | `drop:<non-empty reason>` | `none`.
 * This module checks the shape only. The Stop hook checks `path@sha` with local git.
 * Every error is { field, reason } so the caller can say exactly what to fix.
 */
const fs = require('fs');
const path = require('path');
const store = require('./handoff-store.js');

const TOTAL_LIMIT = 1800;
const INTENT_MIN = 20;
const INTENT_MAX = 240;
const ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const ID_G = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const OP_RE = /^op:\d+$/;
const KEYS = new Set(['intent', 'next_steps', 'decisions', 'traps', 'open_questions', 'landing']);
const ALLOWED = 'intent, next_steps, decisions, traps, open_questions, landing';
const NOTE_HEAD = '## 模型段';
const LIVE_SECTIONS = ['IN_FLIGHT', 'UNLANDED', 'AWAITING_MY_ACCEPT', 'NEEDS_REPLY'];

// A whole text equal to one of these (after stripping brackets/punctuation/space), or containing one of the phrases.
const PLACEHOLDER_TOKENS = new Set(['無', '无', '略', '同上', '如上', '待補', '待补', 'none', 'n/a', 'na', 'tbd', 'todo', 'null', 'nil', '-', '--', '—', '...', '…']);
const PLACEHOLDER_PHRASES = [/(?:見|看|參考|参考|詳見|see|refer\s+to)\s*`?fleet\s+pm\s+resume/i, /\bfleet\s+pm\s+resume\s*(?:即可|就好|為準)/i];

const isStr = (v) => typeof v === 'string';
const len = (s) => [...s].length;
const err = (field, reason) => ({ field, reason });

function placeholder(text) {
  const t = text.trim();
  const bare = t.replace(/[\s()（）\[\]【】「」"'`.。,，;；:：!！]/g, '').toLowerCase();
  if (bare === '' || PLACEHOLDER_TOKENS.has(bare) || PLACEHOLDER_TOKENS.has(t.toLowerCase())) return true;
  return PLACEHOLDER_PHRASES.some((re) => re.test(t));
}

function checkText(field, v, errors, { min = 1, max = 400 } = {}) {
  if (!isStr(v)) { errors.push(err(field, 'must be a string')); return false; }
  const t = v.trim();
  if (len(t) < min) { errors.push(err(field, min > 1 ? `too short (min ${min} chars)` : 'empty')); return false; }
  if (len(t) > max) { errors.push(err(field, `too long (max ${max} chars)`)); return false; }
  if (/[\r\n]/.test(v)) { errors.push(err(field, 'must be one line (no newline)')); return false; }
  if (placeholder(t)) { errors.push(err(field, `placeholder text "${t}" is not content`)); return false; }
  return true;
}

function refOk(ref) { return isStr(ref) && (ID_RE.test(ref) || SHA_RE.test(ref) || OP_RE.test(ref)); }

/** One landing row, or null when it is not exactly one of the four forms. No git and no hub. */
function classifyLandingRow(row) {
  if (!isStr(row) || /[\r\n]/.test(row)) return null;
  if (row === 'none') return { kind: 'none' };
  if (/^task:[0-9A-HJKMNP-TV-Z]{26}$/.test(row)) return { kind: 'task', id: row.slice(5) };
  if (row.startsWith('drop:')) {
    const reason = row.slice(5).trim();
    if (!reason) return null;
    return { kind: 'drop', reason };
  }
  const at = row.lastIndexOf('@');
  if (at <= 0) return null;
  const file = row.slice(0, at);
  const sha = row.slice(at + 1);
  if (!file || file.startsWith('task:') || file.startsWith('drop:') || !SHA_RE.test(sha)) return null;
  return { kind: 'path', path: file, sha };
}

/** Structural + placeholder + size rules; needs no live data. role = 'pm' | 'worker'. */
function validateSchema(note, role) {
  const errors = [];
  if (!note || typeof note !== 'object' || Array.isArray(note)) return [err('note', 'must be a JSON object')];
  for (const k of Object.keys(note)) if (!KEYS.has(k)) errors.push(err(k, `unknown field (allowed: ${ALLOWED})`));

  if (note.intent === undefined || note.intent === null || note.intent === '') {
    if (role === 'pm') errors.push(err('intent', `required for the pm seat (${INTENT_MIN}-${INTENT_MAX} chars)`));
  } else if (role === 'pm') checkText('intent', note.intent, errors, { min: INTENT_MIN, max: INTENT_MAX });
  else checkText('intent', note.intent, errors, { min: 1, max: INTENT_MAX });

  const steps = note.next_steps;
  if (!Array.isArray(steps) || steps.length === 0) errors.push(err('next_steps', 'must be a non-empty array'));
  else {
    steps.forEach((s, i) => {
      const f = `next_steps[${i}]`;
      if (!s || typeof s !== 'object' || Array.isArray(s)) { errors.push(err(f, 'must be an object {kind, text, ref?, who?}')); return; }
      for (const k of Object.keys(s)) if (!['kind', 'text', 'ref', 'who'].includes(k)) errors.push(err(`${f}.${k}`, 'unknown field'));
      if (s.kind !== 'act' && s.kind !== 'wait') errors.push(err(`${f}.kind`, 'must be "act" or "wait"'));
      checkText(`${f}.text`, s.text, errors);
      if (s.ref !== undefined && !refOk(s.ref)) errors.push(err(`${f}.ref`, 'must be a 26-char ticket id, a commit sha or op:<n>'));
      if (s.who !== undefined) checkText(`${f}.who`, s.who, errors, { max: 80 });
      if (s.kind === 'wait' && s.who === undefined && s.ref === undefined) errors.push(err(`${f}.who`, 'a wait item needs who (or a ref)'));
    });
    const valid = steps.filter((s) => s && typeof s === 'object');
    if (valid.length && valid.every((s) => s.kind === 'act') && !valid.some((s) => isStr(s.ref) && ID_RE.test(s.ref))) {
      errors.push(err('next_steps', 'all items are act: at least one must carry the ref of an in-flight ticket id'));
    }
  }

  const decisions = note.decisions === undefined ? [] : note.decisions;
  if (!Array.isArray(decisions)) errors.push(err('decisions', 'must be an array'));
  else decisions.forEach((d, i) => {
    const f = `decisions[${i}]`;
    if (!d || typeof d !== 'object' || Array.isArray(d)) { errors.push(err(f, 'must be an object {text, ref}')); return; }
    for (const k of Object.keys(d)) if (!['text', 'ref'].includes(k)) errors.push(err(`${f}.${k}`, 'unknown field'));
    checkText(`${f}.text`, d.text, errors);
    if (!refOk(d.ref)) errors.push(err(`${f}.ref`, 'required: a 26-char ticket id, a commit sha or op:<n>'));
  });

  for (const name of ['traps', 'open_questions']) {
    const arr = note[name] === undefined ? [] : note[name];
    if (!Array.isArray(arr)) errors.push(err(name, 'must be an array of strings'));
    else arr.forEach((t, i) => checkText(`${name}[${i}]`, t, errors));
  }

  if (note.landing !== undefined) {
    if (!Array.isArray(note.landing) || note.landing.length === 0) errors.push(err('landing', 'must be a non-empty array'));
    else note.landing.forEach((row, i) => {
      if (!classifyLandingRow(row)) errors.push(err(`landing[${i}]`, 'must be <path>@<sha>, task:<26-char id>, drop:<reason>, or none'));
    });
  }

  if (!errors.length && len(JSON.stringify(note)) > TOTAL_LIMIT) errors.push(err('note', `total JSON longer than ${TOTAL_LIMIT} chars`));
  return errors;
}

/** The body that follows the "## 模型段" heading. Deterministic: parse(render(n)) deep-equals the normalised n. */
function render(note) {
  const out = [];
  if (isStr(note.intent) && note.intent.trim()) out.push(`intent: ${note.intent.trim()}`);
  out.push('### next_steps');
  for (const s of note.next_steps) out.push(`- ${JSON.stringify(trimItem(s))}`);
  out.push('### decisions');
  for (const d of note.decisions || []) out.push(`- ${JSON.stringify(trimItem(d))}`);
  out.push('### traps');
  for (const t of note.traps || []) out.push(`- ${t.trim()}`);
  out.push('### open_questions');
  for (const t of note.open_questions || []) out.push(`- ${t.trim()}`);
  if (Array.isArray(note.landing)) {
    out.push('### landing');
    for (const row of note.landing) out.push(`- ${String(row).trim()}`);
  }
  return out.join('\n');
}

function trimItem(o) {
  const r = {};
  for (const k of ['kind', 'text', 'ref', 'who']) if (o[k] !== undefined) r[k] = typeof o[k] === 'string' ? o[k].trim() : o[k];
  return r;
}

/** Inverse of render(). Returns null when the body is not in the rendered shape. */
function parse(body) {
  const note = { next_steps: [], decisions: [], traps: [], open_questions: [] };
  let cur = null;
  for (const line of String(body).split('\n')) {
    let m;
    if ((m = /^intent: (.*)$/.exec(line))) { note.intent = m[1]; continue; }
    if ((m = /^### (next_steps|decisions|traps|open_questions|landing)$/.exec(line))) { cur = m[1]; continue; }
    if (!cur || !line.startsWith('- ')) { if (line.trim()) return null; continue; }
    const v = line.slice(2);
    if (cur === 'landing') { note.landing = note.landing || []; note.landing.push(v); continue; }
    if (cur === 'next_steps' || cur === 'decisions') {
      try { note[cur].push(JSON.parse(v)); } catch { return null; }
    } else note[cur].push(v);
  }
  return note;
}

function noteBody(text) {
  const i = text.indexOf(`\n${NOTE_HEAD}\n`);
  return i < 0 ? null : text.slice(i + NOTE_HEAD.length + 2).replace(/\s+$/, '');
}

/** Ticket ids visible in the live sections (union of IN_FLIGHT / UNLANDED / AWAITING_MY_ACCEPT / NEEDS_REPLY / worker tasks). */
function liveUnion(profile) {
  const ids = new Set();
  let truncated = !!profile.hub_truncated;
  let unavailable = false;
  let unavailableReason = null;
  for (const src of Object.values(profile.sources || {})) {
    if (src && src.status === 'cached') { unavailable = true; unavailableReason = unavailableReason || src.reason || 'cached'; continue; }
    if (!src || src.sections === undefined && src.rows === undefined) continue;
    if (src.status === 'unavailable') unavailable = true; // 'partial'（有 stdout）仍貢獻可比對的單號，不再整段視為不可用
    const groups = src.sections ? LIVE_SECTIONS.map((n) => src.sections[n]).filter(Boolean) : [src];
    for (const g of groups) {
      if (g.total > g.shown) truncated = true;
      for (const row of g.rows || []) for (const m of String(row).match(ID_G) || []) ids.add(m);
    }
  }
  // 查單來源（resume / tasks）不可用時，reason 帶上原因（如「task query 失敗」），警告要附上它。
  for (const [name, src] of Object.entries(profile.sources || {})) if (src && src.status === 'unavailable' && /resume|tasks/.test(name)) { unavailable = true; unavailableReason = unavailableReason || src.reason || null; }
  for (const id of profile.open_ids || []) ids.add(id);
  return { ids, truncated, unavailable, unavailableReason };
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Rules that need live data. ctx = { profile, prevOpenIds: string[]|null, prevBody: string|null, body: string }.
 * Returns { errors, warnings }. A reference not in the live union is an error, except when the hub list was cut
 * (hub_truncated / rows beyond the quota) or its source is unavailable: then it is a warning "possibly beyond truncation".
 */
function validateLive(note, ctx) {
  const errors = [];
  const warnings = [];
  const live = liveUnion(ctx.profile);
  const soft = live.truncated || live.unavailable;
  const refs = [];
  (note.next_steps || []).forEach((s, i) => { if (isStr(s.ref) && ID_RE.test(s.ref)) refs.push([`next_steps[${i}].ref`, s.ref]); });
  (note.decisions || []).forEach((d, i) => { if (isStr(d.ref) && ID_RE.test(d.ref)) refs.push([`decisions[${i}].ref`, d.ref]); });
  const missing = refs.filter(([, id]) => !live.ids.has(id));
  const verdicts = missing.length && typeof ctx.verifyOpen === 'function' ? ctx.verifyOpen(missing.map(([, id]) => id)) : null;
  for (const [field, id] of refs) {
    if (live.ids.has(id)) continue;
    const v = verdicts && verdicts[id];
    if (v === 'open') continue; // hub 認得且仍在途：不是誤報也不是缺漏
    if (v === 'closed') { errors.push(err(field, `${id} is closed in the hub`)); continue; }
    if (soft) warnings.push({ field, reason: `${id} not in the live sections; possibly beyond the truncation (${live.unavailable ? `source unavailable${live.unavailableReason ? ` (${live.unavailableReason})` : ''}` : 'hub list cut'})` });
    else errors.push(err(field, `${id} is not in any live section (in_flight / UNLANDED / AWAITING_MY_ACCEPT / NEEDS_REPLY)`));
  }
  const steps = note.next_steps || [];
  if (steps.length && steps.every((s) => s.kind === 'act') && live.ids.size && !steps.some((s) => live.ids.has(s.ref)) && !soft) {
    errors.push(err('next_steps', 'all items are act: at least one ref must be an in-flight ticket id from the live sections'));
  }
  const delta = ctx.prevOpenIds && !sameSet(ctx.prevOpenIds, ctx.profile.open_ids || []);
  if (delta && ctx.prevBody !== null && ctx.prevBody !== undefined && ctx.prevBody.trim() === ctx.body.trim()) {
    errors.push(err('note', 'open work changed since the previous handoff (open_ids differ) but the model section is a verbatim copy of the previous one'));
  }
  // 查單讀不到一定要講，即使這份筆記沒有任何需要比對的單號。
  if (live.unavailable && !warnings.length) warnings.push({ field: 'refs', reason: `ticket query unavailable${live.unavailableReason ? ` (${live.unavailableReason})` : ''}; refs not verified` });
  return { errors, warnings };
}

const fmErr = (text, key) => (new RegExp(`^${key}: (.*)$`, 'm').exec(text) || [])[1];

/**
 * Stop-gate check on the seat's store (never mtime): LATEST_WITH_NOTE must hold a freshly written (model_note: present,
 * not carried) section that still passes the schema, and be at least as new as the last open_ids change.
 * Returns { valid, reason, file, path }.
 */
function gateStatus(seat, env = process.env) {
  let dir;
  try { dir = store.resolveDir(seat, undefined, env); } catch { return { valid: false, reason: 'invalid seat name' }; }
  const rows = store.readIndex(dir).sort((a, b) => a.seq - b.seq);
  const name = store.readPointer(dir, 'LATEST_WITH_NOTE');
  if (!name) return { valid: false, reason: 'no handoff with a model section yet' };
  const row = rows.find((r) => r.file === name);
  let text;
  try { text = fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return { valid: false, reason: `${name} unreadable` }; }
  const base = { file: name, path: path.join(dir, name), ts: row ? row.ts : undefined };
  if (fmErr(text, 'model_note') !== 'present') return { ...base, valid: false, reason: 'latest model section is carried over, not written this round' };
  const role = fmErr(text, 'role') === 'pm' ? 'pm' : 'worker';
  const body = noteBody(text);
  const note = body === null ? null : parse(body);
  if (!note) return { ...base, valid: false, reason: 'model section not in the rendered shape' };
  const errors = validateSchema(note, role);
  if (errors.length) return { ...base, valid: false, reason: `${errors[0].field}: ${errors[0].reason}` };
  if (row) {
    let i = rows.length - 1;
    while (i > 0 && sameSet(rows[i].open_ids || [], rows[i - 1].open_ids || [])) i--;
    if (row.seq < rows[i].seq) return { ...base, valid: false, reason: `open work changed at seq ${rows[i].seq} after this model section (seq ${row.seq})` };
  }
  return { ...base, valid: true };
}

module.exports = { validateSchema, validateLive, render, parse, noteBody, liveUnion, gateStatus, placeholder, classifyLandingRow, TOTAL_LIMIT };
