#!/usr/bin/env node
/**
 * pm-intake-b — Stop, PM seat only (default-on).
 *
 * A reply needs an intake verdict when this turn (after the last real user entry)
 * either dispatched (a `mcp__fleet__dispatch` tool_use, or a Bash command containing
 * `fleet dispatch`), or the reply has an advice word (建議 / 推薦 / 我會派 / 派給) together
 * with an option marker (選項 / 方案 / `A)` / `(A)` / `推薦 X`). A status report with
 * advice words but no option marker and no dispatch is not asked.
 *
 * The verdict is recorded by `scripts/pm-intake-verdict.sh <verdict> <ref> [<3rd>]`,
 * which appends a `source:"script"` JSON line to `$PM_INTAKE_LOG` (default
 * `${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/pm-intake.jsonl`). A script record newer than
 * the last user entry passes. If transcript entries carry no timestamp, the last script
 * record within 10 minutes whose session_id matches (or is empty) passes.
 *
 * Legacy: a reply that carries its own `判定：已經有|部分有|沒有|衝突` line is checked as
 * before: evidence is on that line or the next (path@sha `[\w./-]+@[0-9a-f]{7,40}` or a
 * 26-char Crockford task id). `已經有` / `部分有` also need `待確認 <26-char id>` (or another
 * task id); `沒有` must name the lane (`擁有 lane：<name>`) or `requested.md`. Such a line is
 * logged after a host-name scan against `$PM_HOST_DENY_FILE` (default /etc/lab/deny.txt;
 * missing file = no scan; a hit refuses the write and blocks).
 *
 * Also (D3): a card parked in pending_dispatch after the last user entry, still unbound, blocks and is listed.
 *
 * Missing pieces block once: `{"decision":"block","reason":...}`. `stop_hook_active: true`
 * does not block again. Fail-open on internal errors: one stderr line, exit 0.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveFleetSeat } = require('./_shared/fleet-seat.js');

const VERDICT_RE = /判定：(已經有|部分有|沒有|衝突)/;
const REF_RE = /[\w./-]+@[0-9a-f]{7,40}/gi;
const TASK_RE = /[0-9A-HJKMNP-TV-Z]{26}/g;
const ADVICE_WORD_RE = /建議|推薦|我會派|派給/;
const OPTION_RE = /選項|方案|\(A\)|\bA\)|推薦\s*[A-Z]/;
const FALLBACK_WINDOW_MS = 10 * 60 * 1000;
const LANE_RE = /擁有(?:的)?(?:\s*lane)?\s*[：:]\s*\S+|lane\s*[：:]\s*\S+|requested\.md/;

function parseEntries(raw) {
  const out = [];
  for (const line of String(raw).split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip */ }
  }
  return out;
}

function roleOf(entry) {
  return entry && (entry.type || (entry.message && entry.message.role));
}

function isRealUser(entry) {
  if (roleOf(entry) !== 'user') return false;
  const content = entry.message && entry.message.content;
  if (Array.isArray(content)) return content.some((b) => b && b.type !== 'tool_result');
  return true;
}

function lastUserIndex(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) if (isRealUser(entries[i])) return i;
  return -1;
}

function lastAssistantText(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (roleOf(entry) !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
    }
    return '';
  }
  return '';
}

function turnDispatched(entries, userIdx) {
  for (const entry of entries.slice(userIdx + 1)) {
    if (roleOf(entry) !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || b.type !== 'tool_use') continue;
      if (b.name === 'mcp__fleet__dispatch') return true;
      if (b.name === 'Bash' && b.input && /fleet\s+dispatch/.test(String(b.input.command || ''))) return true;
    }
  }
  return false;
}

function isAdvice(text) {
  return ADVICE_WORD_RE.test(text) && OPTION_RE.test(text);
}

function logPath() {
  return process.env.PM_INTAKE_LOG
    || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'autopilot', 'pm-intake.jsonl');
}

function scriptRecords() {
  let raw;
  try { raw = fs.readFileSync(logPath(), 'utf8'); } catch { return []; }
  return parseEntries(raw).filter((r) => r && r.source === 'script');
}

function scriptRecordedThisTurn(entries, userIdx, sessionId) {
  const records = scriptRecords();
  const userTs = userIdx >= 0 ? Date.parse(entries[userIdx].timestamp) : NaN;
  if (Number.isFinite(userTs)) return records.some((r) => Date.parse(r.ts) > userTs);
  const last = records[records.length - 1];
  if (!last) return false;
  const age = Date.now() - Date.parse(last.ts);
  const sidOk = !last.session_id || !sessionId || last.session_id === sessionId;
  return Number.isFinite(age) && age <= FALLBACK_WINDOW_MS && sidOk;
}

function verdictAt(text) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(VERDICT_RE);
    if (m) return { kind: m[1], index: i, window: [lines[i], lines[i + 1] || ''].join('\n') };
  }
  return null;
}

function taskIds(s) {
  return [...String(s).matchAll(TASK_RE)].map((m) => m[0]);
}

function missingPieces(text, verdict) {
  const missing = [];
  if (!verdict) {
    missing.push('判定行 `判定：已經有|部分有|沒有|衝突`');
    return missing;
  }
  const refs = verdict.window.match(new RegExp(REF_RE.source, 'gi')) || [];
  const windowIds = taskIds(verdict.window);
  if (refs.length === 0 && windowIds.length === 0) missing.push('證據 path@sha 或 26 字 task id（寫在判定行或下一行）');
  if (verdict.kind === '已經有' || verdict.kind === '部分有') {
    const pending = text.match(/待確認\s+([0-9A-HJKMNP-TV-Z]{26})/);
    const allIds = taskIds(text);
    const evidenceIsTask = refs.length === 0 && windowIds.length > 0;
    const extra = evidenceIsTask ? allIds.filter((id) => id !== windowIds[0]).length > 0 : allIds.length > 0;
    if (!pending && !extra) missing.push('擁有 lane 的確認 task id，或這一行：`待確認 <26 字 task id>`');
  }
  if (verdict.kind === '沒有' && !LANE_RE.test(text)) missing.push('擁有 lane（`擁有 lane：<name>`）或 `requested.md`');
  return missing;
}

function denyNames(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.length >= 2);
}

function hostHit(line, names) {
  return names.find((name) => line.includes(name)) || null;
}

function decideIntake(input) {
  if (resolveFleetSeat(input) !== 'pm') return { action: 'silent' };
  if (input && input.stop_hook_active === true) return { action: 'pass' };
  const tp = input && input.transcript_path;
  if (typeof tp !== 'string' || !tp) return { action: 'pass' };
  const entries = parseEntries(fs.readFileSync(tp, 'utf8'));
  const text = lastAssistantText(entries);
  if (!text.trim()) return { action: 'pass' };
  const userIdx = lastUserIndex(entries);
  const verdict = verdictAt(text);
  if (!verdict) {
    if (!turnDispatched(entries, userIdx) && !isAdvice(text)) return { action: 'pass' };
    if (scriptRecordedThisTurn(entries, userIdx, input && input.session_id)) return { action: 'pass' };
    return {
      action: 'block',
      reason: 'intake 判定缺：請呼叫 scripts/pm-intake-verdict.sh <已經有|部分有|沒有|衝突> <task id 或 path@sha>',
      log: null,
    };
  }
  const missing = missingPieces(text, verdict);
  const denyFile = process.env.PM_HOST_DENY_FILE || '/etc/lab/deny.txt';
  const record = JSON.stringify({
    ts: new Date().toISOString(),
    verdict: verdict.kind,
    window: verdict.window,
  });
  const hit = hostHit(record, denyNames(denyFile));
  if (hit) {
    return { action: 'block', reason: `主機名稱掃描命中 ${hit}，拒絕寫入 intake 紀錄`, log: null };
  }
  if (missing.length) {
    return {
      action: 'block',
      reason: `intake 判定缺：${missing.join('；')}`,
      log: record,
    };
  }
  return { action: 'pass', log: record };
}

// D3 (pm tracking-loss plan v3 M3): list the cards parked in this turn that are still unbound.
// Registered state only (card store); the reply text is never matched.
function unboundThisTurn(input, entries) {
  const cwd = input && input.cwd;
  if (typeof cwd !== 'string' || !cwd) return null;
  const userIdx = lastUserIndex(entries || []);
  if (userIdx < 0) return null;
  const userTs = Date.parse(entries[userIdx].timestamp);
  if (!Number.isFinite(userTs)) return null;
  const { projectScopeFiles, readEntries, findCard } = require('../scripts/open-decision.js');
  const files = projectScopeFiles(cwd, { all: true });
  if (!Array.isArray(files)) return null;
  const seen = new Set();
  const lines = [];
  for (const file of files) {
    const cards = readEntries(file, { all: true });
    if (!Array.isArray(cards)) return null;
    for (const card of cards) {
      if (!card || typeof card.id !== 'string' || seen.has(card.id)) continue;
      if (card.status !== 'pending_dispatch') continue;
      const parked = Date.parse(card.pending_dispatch_at);
      if (!Number.isFinite(parked) || parked < userTs) continue;
      seen.add(card.id);
      const won = findCard(cwd, card.id, { all: true });
      const entry = won && won.entry;
      if (!entry || entry.status !== 'pending_dispatch') continue;
      const wonAt = Date.parse(entry.pending_dispatch_at);
      if (!Number.isFinite(wonAt) || wonAt < userTs) continue;
      if (entry.dispatched_task_id || entry.dispatched_msg_id || entry.done_note) continue;
      const aid = entry.answer_id ? ` answer_id=${entry.answer_id}` : '';
      lines.push(
        `${entry.id}${aid}：node scripts/open-decision.js close --id ${entry.id} --dispatched <task_id> | --dispatched-msg <message_id> | done --id ${entry.id} --note <evidence>`,
      );
    }
  }
  if (!lines.length) return null;
  return lines.join('\n');
}

function decide(input) {
  if (resolveFleetSeat(input) !== 'pm') return { action: 'silent' };
  if (input && input.stop_hook_active === true) return { action: 'pass' };
  const intake = decideIntake(input);
  let extra = null;
  try {
    const tp = input && input.transcript_path;
    if (typeof tp !== 'string' || !tp) return intake;
    if (typeof (input && input.cwd) !== 'string' || !input.cwd) return intake;
    const entries = parseEntries(fs.readFileSync(tp, 'utf8'));
    extra = unboundThisTurn(input, entries);
  } catch (_err) {
    return intake;
  }
  if (!extra) return intake;
  if (intake && intake.action === 'block') {
    return { action: 'block', reason: `${intake.reason}\n${extra}`, log: intake.log };
  }
  return { action: 'block', reason: extra, log: intake ? intake.log : null };
}

function main() {
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const result = decide(input && typeof input === 'object' ? input : {});
    if (result.log) {
      const file = logPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${result.log}\n`);
    }
    if (result.action === 'block') {
      process.stdout.write(`${JSON.stringify({ decision: 'block', reason: result.reason })}\n`);
    }
  } catch (err) {
    process.stderr.write(`pm-intake-b: fail-open: ${err && err.message}\n`);
  }
}

if (require.main === module) main();

module.exports = { decide, isAdvice, missingPieces };
