'use strict';
// gateway-backend.js — decide WHICH backend actually answered, from the relay's record.
//
// Incident (Fleet-Task 01MAY3M5MHDSBVBNB6X6K65ZMS): a dispatch that named GLM-5.3-Flash was
// answered by a stand-in (`glm-standin-glimmer`, actually Glimmer 1.5) and the result still
// read status=reviewed / endpoint=glm_local, so nothing showed the substitution. `served_model`
// cannot be the criterion — it comes from the executor's own transcript, which the stand-in also
// controls. The gateway response header `x-backend` is the only trustworthy signal.
//
// The per-dispatch relay (lib/no-redirect-relay.js --backend-file) writes one line per inference
// response (POST .../messages; auxiliary requests carry no x-backend and are not recorded):
// `x_backend <value>` when the header was present, `x_backend missing` when it was not.
// This reader turns those lines into a verdict. It never writes, and it never sees a key or an
// authorization header — the relay only ever records the x-backend value.
//
// Rules (one dispatch may make several requests):
//   - ANY response whose value contains "standin"  => invalid, the stand-in answered.
//   - ANY response with no x-backend header        => invalid, the backend is unknown.
//   - otherwise                                     => valid; family comes from the ACTUAL value.
// A caller that only records (the implementer rails) reads `xBackend` and ignores `valid`;
// the review rail refuses to report `reviewed` when `valid` is false.
//
// CLI:  node scripts/lib/gateway-backend.js decide --file <path> [--family-of <engine>]
//       prints one JSON object; exit 0 always (an unreadable file is a verdict, not a crash).
//       {"xBackend":<string|null>,"valid":<bool>,"reason":<string|null>,"family":<string>,"values":[...]}

const fs = require('node:fs');

const STANDIN_RE = /standin/i;

function parseArgs(argv) {
  const out = { file: '', cmd: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!out.cmd && !a.startsWith('-')) { out.cmd = a; continue; }
    if (a === '--file' && i + 1 < argv.length) out.file = argv[++i];
    else if (a.startsWith('--file=')) out.file = a.slice('--file='.length);
  }
  return out;
}

// One relay record line -> { value } or { missing: true }. Anything unparseable is ignored
// (a partial last write from a killed relay must not invent a backend).
function parseLines(text) {
  const out = [];
  for (const raw of String(text == null ? '' : text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line) continue;
    if (line === 'x_backend missing') { out.push({ missing: true }); continue; }
    const m = /^x_backend (.+)$/.exec(line);
    if (!m) continue;
    const value = m[1].trim();
    if (value) out.push({ value });
  }
  return out;
}

// `values` are the distinct backends observed, in first-seen order. `missing` counts responses
// that carried no x-backend header at all.
function readRecords(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { values: [], missing: 0, unreadable: true }; }
  const rows = parseLines(text);
  const values = [];
  let missing = 0;
  for (const r of rows) {
    if (r.missing) { missing++; continue; }
    if (!values.includes(r.value)) values.push(r.value);
  }
  return { values, missing, unreadable: false };
}

// The actual backends decide the family, never the requested model name: a stand-in behind
// GLM's name answers as GLIMMER, and the family gate has to see what really answered.
function familyOfBackend(values, familyOfEngine) {
  if (typeof familyOfEngine !== 'function' || !values.length) return 'unknown';
  const fams = [];
  for (const v of values) {
    const f = String(familyOfEngine(v) || 'unknown');
    if (f && f !== 'unknown' && !fams.includes(f)) fams.push(f);
  }
  if (!fams.length) return 'unknown';
  // Several distinct families in one dispatch is itself a substitution signal.
  return fams.length === 1 ? fams[0] : 'mixed';
}

function decide(file, opts = {}) {
  const { values, missing, unreadable } = readRecords(file);
  // No record at all. A local-gateway dispatch that produced nothing means the header was
  // never obtained — the backend is unknown, which the review rail must not accept.
  if (unreadable || !values.length) {
    return {
      xBackend: null,
      valid: false,
      reason: unreadable ? 'x_backend_unreadable' : 'x_backend_missing',
      family: 'unknown',
      values: [],
      missing,
    };
  }
  const standin = values.find((v) => STANDIN_RE.test(v));
  if (standin) {
    return {
      xBackend: values.join(','),
      valid: false,
      reason: `x_backend_standin:${standin}`,
      family: familyOfBackend(values, opts.familyOfEngine),
      values,
      missing,
    };
  }
  if (missing > 0) {
    return {
      xBackend: values.join(','),
      valid: false,
      reason: 'x_backend_missing',
      family: familyOfBackend(values, opts.familyOfEngine),
      values,
      missing,
    };
  }
  const family = familyOfBackend(values, opts.familyOfEngine);
  // Two families in one dispatch means the engine that was asked for did not answer alone: one
  // request was served by something else. Not a stand-in by name, so the rule above cannot see
  // it — but it is the same substitution, so it is not a valid review either.
  if (family === 'mixed') {
    return {
      xBackend: values.join(','),
      valid: false,
      reason: `x_backend_family_mixed:${values.join(',')}`,
      family,
      values,
      missing,
    };
  }
  return {
    xBackend: values.join(','),
    valid: true,
    reason: null,
    family,
    values,
    missing,
  };
}

function main() {
  const { cmd, file } = parseArgs(process.argv.slice(2));
  if (cmd !== 'decide' || !file) {
    process.stderr.write('gateway-backend: usage: decide --file <path>\n');
    process.exit(2);
  }
  let familyOfEngine;
  try { familyOfEngine = require('./stage-write').familyOfEngine; } catch { familyOfEngine = undefined; }
  process.stdout.write(`${JSON.stringify(decide(file, { familyOfEngine }))}\n`);
}

if (require.main === module) main();

module.exports = { decide, readRecords, parseLines, familyOfBackend, STANDIN_RE };