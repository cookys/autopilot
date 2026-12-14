'use strict';

/**
 * delivery-receipt.js — the delivery receipt a finished sub-execution hands back: one normalized
 * object read from the manifest a rail already writes. No new format: the fields are read out of
 * the existing writers.
 *
 *   readReceiptFile(filePath)   -> { ok: true, receipt } | { ok: false, error }
 *   receiptFromDoc(doc)         -> { task, commit, files, tip_verify, evidence_ref, final_status }
 *
 * Accepted inputs (both are the rails' own documents):
 *   - the dispatch-hetero.sh manifest (~/.autopilot/state/autopilot-dispatch-runs/<run_id>.manifest.json,
 *     write_manifest + manifest_finalize): task comes from "fleet_task", commit from "commit",
 *     final_status from "final_status" (stamped at finalize).
 *   - the ticket-run.sh --out state (write_state): task from "task", terminal from "terminal".
 *
 * Per-field mapping:
 *   task         fleet_task | task, a 26-char ULID, else null
 *   commit       commit | merge_sha | the tip sha of steps[].sha, a 7..64 hex sha, else null
 *   files        files_changed (a count) else the changed paths of the last non-skipped step, else null
 *   tip_verify   the tip_verify status scalar (pass|fail|timeout|no_source|skipped_by_flag), else null
 *   evidence_ref receipt paths the run recorded (evidence_pack refs, or the review step's receipt
 *                log), else null
 *   final_status final_status | terminal, else null
 *
 * Binary/none semantics: a field the document does not carry is null, never invented. A document
 * that is not a JSON object is an error, never a receipt of nulls: readReceiptFile reports it as
 * {ok:false}, and receiptFromDoc (the exported direct entry, sharing the same object gate) throws
 * a TypeError naming the same rule.
 * Node >= 20.10, built-ins only.
 */

const fs = require('fs');

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const TIP_STATUSES = new Set(['pass', 'fail', 'timeout', 'no_source', 'skipped_by_flag']);
const NOISE_STEP_STATUSES = new Set(['skipped']);

const str = (v) => (typeof v === 'string' && v ? v : null);

// The shared object gate: a document that is not a JSON object is an error, never a
// receipt of nulls. readReceiptFile turns the throw into {ok:false}; receiptFromDoc
// (the exported direct entry) propagates it — both reject the same documents.
function assertObject(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new TypeError('manifest is not a JSON object');
  }
}

function taskOf(doc) {
  const t = str(doc.fleet_task) || str(doc.task);
  return t && ULID_RE.test(t) ? t : null;
}

function commitOf(doc) {
  // Prefer the rail's own commit fields; fall back to the last step that acted on a tip.
  for (const v of [doc.commit, doc.merge_sha]) {
    const s = str(v);
    if (s && SHA_RE.test(s)) return s;
  }
  if (Array.isArray(doc.steps)) {
    for (let i = doc.steps.length - 1; i >= 0; i--) {
      const st = doc.steps[i];
      if (!st || typeof st !== 'object') continue;
      if (NOISE_STEP_STATUSES.has(String(st.status || ''))) continue;
      const s = str(st.sha);
      if (s && SHA_RE.test(s)) return s;
    }
  }
  return null;
}

function filesOf(doc) {
  if (Number.isInteger(doc.files_changed) && doc.files_changed >= 0) return doc.files_changed;
  if (Array.isArray(doc.steps)) {
    for (let i = doc.steps.length - 1; i >= 0; i--) {
      const st = doc.steps[i];
      if (!st || typeof st !== 'object') continue;
      if (NOISE_STEP_STATUSES.has(String(st.status || ''))) continue;
      if (Array.isArray(st.files) && st.files.every((f) => typeof f === 'string')) return st.files;
    }
  }
  return null;
}

function tipVerifyOf(doc) {
  const t = doc.tip_verify;
  if (typeof t === 'string') return TIP_STATUSES.has(t) ? t : null;
  if (t && typeof t === 'object' && typeof t.status === 'string' && TIP_STATUSES.has(t.status)) return t.status;
  return null;
}

function evidenceRefOf(doc) {
  const ep = doc.evidence_pack;
  if (ep && typeof ep === 'object' && Array.isArray(ep.refs)) {
    const refs = ep.refs.filter((r) => typeof r === 'string' && r);
    if (refs.length) return refs;
  }
  if (Array.isArray(doc.steps)) {
    for (let i = doc.steps.length - 1; i >= 0; i--) {
      const st = doc.steps[i];
      if (!st || typeof st !== 'object') continue;
      if (String(st.step || '') !== 'review') continue;
      const s = str(st.log);
      if (s) return [s];
    }
  }
  return null;
}

function finalStatusOf(doc) {
  return str(doc.final_status) || str(doc.terminal);
}

function receiptFromDoc(doc) {
  // The shared object gate (assertObject): a non-object document is an error, never a
  // receipt of nulls. readReceiptFile catches the same throw into {ok:false}.
  assertObject(doc);
  return {
    task: taskOf(doc),
    commit: commitOf(doc),
    files: filesOf(doc),
    tip_verify: tipVerifyOf(doc),
    evidence_ref: evidenceRefOf(doc),
    final_status: finalStatusOf(doc),
  };
}

function readReceiptFile(filePath) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return { ok: false, error: `cannot read manifest (${err.message})` };
  }
  try {
    return { ok: true, receipt: receiptFromDoc(doc) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { readReceiptFile, receiptFromDoc };