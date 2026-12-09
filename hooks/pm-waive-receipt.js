#!/usr/bin/env node
/**
 * pm-waive-receipt — PostToolUse/mcp__fleet__task_accept: the server receipt of a waive accept
 * (PM ruling A condition 1, Fleet-Task 01M9CY737K7T7JEJ22JJXY1KHC).
 *
 * The server-side M9 waive channel (`task_accept` with `waive: ["<n>:<reason>", ...]`) requires a
 * reason and opens a follow-up task for every waive it accepts. This hook reads the tool response
 * AFTER the call ran and looks for that follow-up task id (a 26-char id that is not the accepted
 * task itself). PostToolUse cannot undo the call, so a missing id is one stderr warning plus a
 * `waive_followup_missing` audit row; a found id is audited as `waive_followup`. It never blocks.
 *
 * The audit rows go to the same decision log and carry the same fields as pm-terminal-call-guard's
 * waive rows ({hook: 'pm-terminal-call-guard', rule, decision, intercepted, task_id, waived, at}),
 * so the waive_count in scripts/usage-week-collect.js counts both files' rows from one source.
 *
 * Fail-open: any error is one stderr line, exit 0. Registered as a post-tool-chain --parallel
 * member (hooks/post-tool-chain-lib.js PARALLEL_MEMBERS), matcher mcp__fleet__task_accept.
 */
'use strict';
require('./_shared/hook-log.js').armStats('pm-waive-receipt', module);

const fs = require('fs');
const path = require('path');
const { logTarget } = require('./_shared/hook-log.js');

// Same 26-char task-id shape pm-terminal-call-guard uses (no I/L/O/U).
const ID26 = /[0-9A-HJKMNP-TV-Z]{26}/g;

// Same decision-log row the guard's own audit() writes: one line, same file, same fields.
function audit(rule, extra, env) {
  try {
    const t = logTarget(env);
    if (!t) return;
    if (t.dflt) fs.mkdirSync(path.dirname(t.file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(t.file, `${JSON.stringify({ hook: 'pm-terminal-call-guard', rule, decision: 'allow', intercepted: false, ...extra, at: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch { /* audit is best effort; this hook must never fail the chain */ }
}

// A successful response only: an error, an interruption or a non-zero exit code has no receipt to
// check (the server did not accept the waive, so it opened no follow-up).
function responded(resp) {
  if (!resp || typeof resp !== 'object') return true;
  if (resp.is_error === true || resp.interrupted === true) return false;
  for (const k of ['exit_code', 'exitCode', 'returncode', 'status_code']) {
    if (typeof resp[k] === 'number' && resp[k] !== 0) return false;
  }
  return true;
}

// The waived item numbers, leniently: the pre gate (pm-terminal-call-guard) already validated the
// entries; here they only label the audit row.
function waivedNumbers(rawWaive) {
  const out = [];
  for (const w of rawWaive) {
    const s = String(w);
    const at = s.indexOf(':');
    if (at > 0 && /^\d+$/.test(s.slice(0, at))) out.push(Number(s.slice(0, at)));
  }
  return out;
}

function decide(input, env) {
  const ti = (input && input.tool_input) || {};
  if (!Array.isArray(ti.waive) || !ti.waive.length) return;
  if (!responded(input.tool_response)) return;
  const resp = input.tool_response;
  const text = typeof resp === 'string' ? resp : (resp === undefined || resp === null ? '' : JSON.stringify(resp));
  const self = String(ti.task_id || '').toUpperCase();
  const re = new RegExp(ID26.source, 'g');
  let followup = null;
  let m;
  while ((m = re.exec(text))) {
    if (m[0] !== self) { followup = m[0]; break; }
  }
  const base = { task_id: String(ti.task_id || ''), waived: waivedNumbers(ti.waive) };
  if (followup) audit('waive_followup', { ...base, followup }, env);
  else {
    process.stderr.write('pm-waive-receipt: waive accept 的回應裡找不到伺服器開出的後續單號（26 碼）。請確認後續單已開。\n');
    audit('waive_followup_missing', base, env);
  }
}

function runHook(stdinText) {
  let input;
  try { input = JSON.parse(stdinText); } catch { return 0; }
  try { decide(input, process.env); } catch (e) {
    process.stderr.write(`pm-waive-receipt: ${e && e.message ? e.message : e}\n`);
  }
  return 0;
}

module.exports = { runHook };

if (require.main === module) {
  try { runHook(fs.readFileSync(0, 'utf8')); } catch (e) { process.stderr.write(`pm-waive-receipt: ${e && e.message ? e.message : e}\n`); }
}
