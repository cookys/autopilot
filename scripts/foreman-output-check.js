#!/usr/bin/env node
// Validate a model response against its preparation JSON; never execute actions.
const fs = require('node:fs');
const args = process.argv.slice(2);
function fatal(message) { console.error(message); process.exit(3); }
if (args.length !== 4 || new Set([args[0], args[2]]).size !== 2 || ![args[0], args[2]].includes('--raw') || ![args[0], args[2]].includes('--prep') || args[1].startsWith('--') || args[3].startsWith('--')) fatal('arguments: expected --raw <file> --prep <file>');
const options = { [args[0]]: args[1], [args[2]]: args[3] };
let raw, prep;
try { raw = fs.readFileSync(options['--raw']); prep = fs.readFileSync(options['--prep'], 'utf8'); } catch (e) { fatal(`file: ${e.message.replace(/[\r\n]/g, ' ')}`); }
try { JSON.parse(prep); } catch { fatal('prep: invalid JSON'); }
const errors = [];
const err = (field, reason) => errors.push(`${field}: ${reason}`);
let value;
if (raw.length > 65536) err('raw', 'exceeds 64KB');
try { value = JSON.parse(raw.toString('utf8')); } catch { err('raw', 'expected one JSON object'); }
if (value === null || typeof value !== 'object' || Array.isArray(value)) { if (value !== undefined) err('raw', 'expected an object'); value = {}; }
const allowed = new Set(['v', 'event_ids', 'gap', 'actions', 'waiting_on', 'evidence']);
for (const k of Object.keys(value)) if (!allowed.has(k)) err(k, 'unknown top-level field');
function scanStrings(x, path) {
  if (typeof x === 'string') { if (/[\uFFFD\u0000-\u0008\u000B-\u001F\u007F-\u009F]/u.test(x)) err(path, 'contains invalid character'); }
  else if (Array.isArray(x)) x.forEach((v, i) => scanStrings(v, `${path}[${i}]`));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { scanStrings(k, path); scanStrings(v, `${path}.${k}`); }
}
scanStrings(value, 'response');
function checkIds(s, field) {
  if (typeof s !== 'string') return;
  const re = /(?<![A-Za-z0-9])[0-9A-HJKMNP-TV-Z]{26}(?![A-Za-z0-9])/g;
  for (const id of s.match(re) || []) if (!prep.includes(id)) err(field, `ticket ${id} absent from prep`);
}
function str(s, field, max) { if (typeof s !== 'string' || !s.trim() || (max && Array.from(s).length > max)) err(field, `must be a nonempty string${max ? ` of at most ${max} characters` : ''}`); checkIds(s, field); }
if (value.v !== 1) err('v', 'must be 1');
if (!Array.isArray(value.event_ids)) err('event_ids', 'must be an array');
else value.event_ids.forEach((id, i) => { if (typeof id !== 'string' || !prep.includes(id) || !id.length) err(`event_ids[${i}]`, 'must be a string present in prep'); });
str(value.gap, 'gap', 500);
if (value.waiting_on !== null && typeof value.waiting_on !== 'string') err('waiting_on', 'must be null or string');
checkIds(value.waiting_on, 'waiting_on');
if (!Array.isArray(value.evidence) || value.evidence.length === 0) err('evidence', 'must be a nonempty array');
else value.evidence.forEach((e, i) => str(e, `evidence[${i}]`));
const cleanActions = [];
if (!Array.isArray(value.actions) || value.actions.length < 1 || value.actions.length > 3) err('actions', 'must contain 1 to 3 actions');
if (Array.isArray(value.actions)) value.actions.forEach((a, i) => {
  const p = `actions[${i}]`;
  if (!a || typeof a !== 'object' || Array.isArray(a)) { err(p, 'must be an object'); return; }
  if (!['dispatch', 'send', 'comment', 'none'].includes(a.type)) err(`${p}.type`, 'unknown type');
  if (a.type === 'none' && (value.actions.length !== 1 || value.waiting_on == null)) err(`${p}.type`, 'none requires a single action and waiting_on');
  str(a.text, `${p}.text`, 2000);
  if (a.type === 'dispatch' || a.type === 'send') {
    if (typeof a.to !== 'string' || !/^[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(a.to) || !prep.includes(a.to)) err(`${p}.to`, 'must be a three-part address present in prep');
  } else if ((a.type === 'comment' || a.type === 'none') && a.to != null) err(`${p}.to`, 'must be null or absent');
  if (a.type === 'dispatch') { str(a.title, `${p}.title`, 120); str(a.done_when, `${p}.done_when`); }
  // Check IDs in optional textual fields even when they are discarded.
  else { checkIds(a.title, `${p}.title`); checkIds(a.done_when, `${p}.done_when`); }
  const clean = { type: a.type };
  if (a.type === 'dispatch' || a.type === 'send') clean.to = a.to;
  if (a.type === 'dispatch') clean.title = a.title;
  clean.text = a.text;
  if (a.type === 'dispatch') clean.done_when = a.done_when;
  cleanActions.push(clean);
});
if (errors.length) { console.log(JSON.stringify({ ok: false, errors })); process.exit(2); }
console.log(JSON.stringify({ v: value.v, event_ids: value.event_ids, gap: value.gap, actions: cleanActions, waiting_on: value.waiting_on, evidence: value.evidence }));
