#!/usr/bin/env node
/**
 * lead-judge-prefilter — PreToolUse/mcp__fleet__send (Fleet-Task 01M9WXR5FSQ9PVR0PTAV9NJCE2)
 *
 * PM ruling: a PRE-FILTER LABEL ONLY, never acted on automatically. When a send
 * carries the `tag: question` header (PM intake header format — the same
 * `key: value` split as hooks/pm-intake-c.js), ask one LOCAL model
 * (scripts/lead-judge-replay.js roster, default `qwen-local`) whether the seat
 * can FOLLOW the recommendation itself or must ESCALATE to the PM. On FOLLOW —
 * and only when the §3 exclusion rules do not hit — rewrite the send content
 * (updatedInput) to insert one line `lead_judge: follow` directly after the
 * `tag:` header line (first line when there is no `tag:` line). PM ruling:
 * label ONLY — the output carries updatedInput and NO permissionDecision, so
 * the label never grants the send any permission and the normal permission
 * prompt still applies. ESCALATE is
 * the default behaviour and is never marked. The Bash `fleet send` path is
 * NOT marked (shell rewriting is brittle; a missed label is harmless).
 *
 * Exclusions (any hit -> no label; a marker line with excluded:true is still
 * recorded): the text carries a version-change/rollback word
 * (換版|回滾|回退|退回|退版|revert|roll ?back), or a line offers backing out to
 * an old version (退回|回到|換回|回滾|舊 plus a 7-40 hex sha or a version number).
 *
 * Fail-open, ALWAYS: model timeout (strict 4 s), any error, an unparseable
 * reply (the same exactly-FOLLOW/ESCALATE rule as the replay), missing auth,
 * an unreadable roster/endpoint — the hook exits 0 with NO output, the
 * question goes out unmarked. This hook NEVER exits 2 and never blocks a send.
 * The hooks.json timeout (6 s) firing means the same: no label, send proceeds.
 *
 * Marker log: one JSON line appended to $HOME/.autopilot/lead-judge/markers.jsonl
 * per conclusive judgement — {at, task_id (from the header), model, ms,
 * excluded}; excluded:true is a §3 exclusion, model '' (no model call).
 * The 7-day check reads the log through
 * `node scripts/lead-judge-replay.js compare --markers … --live … --baseline …`.
 *
 * Knobs: AUTOPILOT_LEAD_JUDGE_PREFILTER=0|off|false|no disables the hook.
 *   AUTOPILOT_LEAD_JUDGE_MODEL   roster model or endpoint name (default qwen-local)
 *   AUTOPILOT_LEAD_JUDGE_RESOLVE resolve-endpoint.sh variant (tests)
 * SUNSET (plan §5): remove this hook, its test, the hooks.json entry, the
 * hooks/README.md row, the marker log, the compare subcommand and the
 * docs/scripts-inventory.md sentence; marker text already sent into fleet
 * history is inert text and stays.
 */
'use strict';
require('./_shared/hook-log.js').armStats('lead-judge-prefilter', module);

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const LJ = require('../scripts/lead-judge-replay.js');

const MARKER_LINE = 'lead_judge: follow';
const MODEL_TIMEOUT_MS = 4000;
// The hooks.json budget is 6 s; keep every child spawn well under it so the
// model call itself gets its full 4 s.
const RESOLVE_TIMEOUT_MS = 2500;
const SPONSEE_TIMEOUT_MS = 2000;

function knobOff(env) {
  const v = env.AUTOPILOT_LEAD_JUDGE_PREFILTER;
  return typeof v === 'string' && ['0', 'off', 'false', 'no'].includes(v.trim().toLowerCase());
}

// The pm-intake header: the leading `key: value` lines (blank lines allowed),
// plus the line index of the `tag:` row so the marker can be inserted after it.
// Header matching strips a trailing carriage return per line (CRLF sends):
// without it the expression cannot consume the `\r` after the value and the
// whole header — tag and all — fails recognition. The ORIGINAL lines are kept
// untouched so the rewritten content preserves what was sent.
function splitHeader(text) {
  const lines = String(text).split('\n');
  const header = {};
  let tagIdx = -1;
  let i = 0;
  for (; i < lines.length; i += 1) {
    const m = /^\s*([a-z_]+):\s*(.*)$/i.exec(lines[i].replace(/\r$/, ''));
    if (!m) { if (lines[i].trim() === '') continue; break; }
    const k = m[1].toLowerCase();
    header[k] = m[2].trim();
    if (k === 'tag' && tagIdx < 0) tagIdx = i;
  }
  return { header, tagIdx, lines };
}

// Insert the marker line after the `tag:` header row, or at the front when the
// content has no `tag:` line — it stays inside the leading header block, so the
// PM sees it first and the PM-intake header parser reads it too.
function insertMarkerLine(lines, tagIdx) {
  const out = lines.slice();
  out.splice(tagIdx >= 0 ? tagIdx + 1 : 0, 0, MARKER_LINE);
  return out.join('\n');
}

const REVERT_WORDS = /換版|回滾|回退|退回|退版|revert|roll\s?back/i;
const BACK_WORDS = /退回|回到|換回|回滾|舊/;
const HEX_SHA = /\b[0-9a-f]{7,40}\b/i;
// An optional v/V prefix counts as the start of the version token: the \b
// before the first digit fails in 「v2.1」 (v is a word char, so no boundary),
// which let a rollback question escape the exclusion.
const VERSION = /\bv?\d+\.\d+(?:\.\d+)*/i;

// Plan §3 mechanical signals: any hit means the question is a version-change
// or rollback topic (or offers backing out to an old pin) -> never labelled.
function exclusionHit(text) {
  const t = String(text || '');
  if (REVERT_WORDS.test(t)) return true;
  for (const line of t.split('\n')) {
    if (BACK_WORDS.test(line) && (HEX_SHA.test(line) || VERSION.test(line))) return true;
  }
  return false;
}

function recordMarker(env, rec) {
  try {
    const dir = path.join(env.HOME || os.homedir(), '.autopilot', 'lead-judge');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'markers.jsonl'), JSON.stringify(rec) + '\n');
  } catch { /* the marker log is best-effort; the send must never be affected */ }
}

// The hooks.json budget is 6 s; force every child spawn well under it so the
// model call itself gets its full 4 s (the caps go AFTER the caller's opts —
// the shared helpers pass their own generous timeouts, which must not win).
const spawn2500 = (bin, argv, opts) => spawnSync(bin, argv, { ...opts, encoding: 'utf8', timeout: RESOLVE_TIMEOUT_MS });
const spawn2000 = (bin, argv, opts) => spawnSync(bin, argv, { ...opts, encoding: 'utf8', timeout: SPONSEE_TIMEOUT_MS });

// The local-model call through the replay's existing gateway path (roster
// model -> resolve-endpoint.sh -> lane header + local bearer -> postMessages).
// Any missing piece answers null (no label).
function judgeFollow(content, env) {
  const modelName = (env.AUTOPILOT_LEAD_JUDGE_MODEL || '').trim() || 'qwen-local';
  const resolved = LJ.resolveModel(modelName);
  if (!resolved) return null;
  const ep = LJ.resolveEndpoint(resolved.endpoint, {
    resolveScript: env.AUTOPILOT_LEAD_JUDGE_RESOLVE || undefined,
    run: spawn2500,
  });
  if (!ep || !ep.ready) return null;
  const ln = LJ.resolveLane({ env, run: spawn2000, fleetBin: env.FLEET_BIN || env.AUTOPILOT_FLEET_BIN || undefined });
  if (!ln || ln.error) return null;
  const auth = LJ.resolveLocalToken({ lane: ln.lane, baseUrl: ep.base_url, tokenEnv: ep.token_env, env, run: spawn2000 });
  if (!auth || auth.error) return null;
  const entry = { question: content, options: LJ.extractOptions(content), recommendation: LJ.extractRecommendation(content) };
  const call = LJ.makeGatewayCall({ baseUrl: ep.base_url, token: auth.token, lane: ln.lane, model: resolved.model });
  return { model: resolved.model, call, prompt: LJ.buildPrompt(entry, false) };
}

// tag:question + FOLLOW + no exclusion -> print the updatedInput rewrite and
// record the marker. Every failure path returns without printing (fail-open).
async function maybeLabel(input, env) {
  const content = input.tool_input.content;
  const { header, tagIdx, lines } = splitHeader(content);
  if ((header.tag || '').toLowerCase() !== 'question') return;
  if (header.lead_judge !== undefined) return; // already marked — never double-insert
  const taskId = header.task_id || '';
  if (exclusionHit(content)) {
    recordMarker(env, { at: new Date().toISOString(), task_id: taskId, model: '', ms: 0, excluded: true });
    return;
  }
  let verdict = null;
  let ms = 0;
  let model = '';
  try {
    const j = judgeFollow(content, env);
    if (j) {
      const t0 = Date.now();
      const reply = await j.call(j.prompt, 0, MODEL_TIMEOUT_MS);
      ms = Date.now() - t0;
      model = j.model;
      verdict = LJ.parseReply(reply);
    }
  } catch { /* timeout / spawn / network: no label, send goes out */ }
  if (verdict === null) return;
  recordMarker(env, { at: new Date().toISOString(), task_id: taskId, model, ms, excluded: false });
  if (verdict !== 'follow') return; // ESCALATE is the default: no label
  // PM ruling: label ONLY — never acted on automatically. The output carries
  // updatedInput (the marker line) and NO permissionDecision: the label must
  // not grant the send anything the normal permission prompt has not granted.
  const out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...input.tool_input, content: insertMarkerLine(lines, tagIdx) },
    },
  };
  process.stdout.write(JSON.stringify(out) + '\n');
}

async function main() {
  const env = process.env;
  if (knobOff(env)) return;
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch { return; }
  const ti = input && input.tool_input;
  if (input && input.tool_name === 'mcp__fleet__send' && ti && typeof ti === 'object' && typeof ti.content === 'string' && ti.content.trim()) {
    await maybeLabel(input, env);
  }
}

if (require.main === module) {
  // This hook never exits 2 and never blocks a send: any failure is a silent
  // exit 0 (no output), so the question goes out unmarked.
  main().catch(() => {});
}

module.exports = { MARKER_LINE, knobOff, splitHeader, insertMarkerLine, exclusionHit, judgeFollow, maybeLabel };
