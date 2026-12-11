#!/usr/bin/env node
/**
 * pm-ask.js — Request register CLI for PM operator asks (askpm.jsonl).
 *
 * Subcommands:
 *   close <ask_id> --evidence <ref>   Dispose ask as closed. The ref is a 7–40 hex commit in the cwd repo, or a 26-char
 *                                     task or message id. Its time must not precede the ask. A file path is always refused.
 *   progress <ask_id> --task <ulid>   Bind the ask to an existing unclosed fleet task (`fleet task show`). Unreadable or already closed is refused.
 *   answer <ask_id> [--reading <line>] [--status-question]
 *                                     Dispose as a pure answer. A status question (keywords, or the flag) requires --reading.
 *   duplicate <ask_id> --of <ask_id|ulid>
 *                                     Dispose as a duplicate of an existing ask or fleet task.
 *   supersede <old_id> <new_id>       Dispose <old_id> as superseded by newer <new_id>
 *   list [--open] [--answers] [--json] [--all]  List asks (<= 30 lines unless --all, `id age first-60-chars`, `… N more`);
 *                                               --json alone prints untruncated {ask_id, at, status} records without ask text
 *   triage [--register <askpm.jsonl>] [--tasks-json <file>] [--json]
 *                                     Per undisposed ask: bound tasks (ask_id in task title), advice 可關 / 綁跑中單 / 沒綁單,
 *                                     plus paste-ready close/progress batch lines (print only, nothing is executed)
 *   undisposed                        Print `未處置 ask 數為 N`
 *   overdue [--hours 24]              List open asks older than N hours (default 24, <= 30 lines)
 *   purge-injected [--drop-prefix <text>]... [--apply]  Remove injected/voided asks and paired rows
 *
 * Exit codes: 0 ok, 2 usage/validation error.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { SCHEMA, append, readRows, isHandoffResume, isInjected, typedText, logFile, stateDir } = require('../hooks/askpm-log');
const { withWriteLock } = require('./lib/jsonl-store');
const { groupKey, normalizeQuestion } = require('./lib/ask-group-key');
const { maskSecrets } = require('./lib/mask-secrets');

const MAX_VIEW_LINES = 30;
const ARCHIVE_DAYS_MS = 14 * 24 * 3600 * 1000;
const PREFIX_WINDOW_MS = 30 * 60 * 1000;
const MIN_PREFIX_LEN = 8;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const CLOSED_TASK_STATES = new Set(['done', 'cancelled', 'canceled', 'declined', 'failed', 'closed', 'merged']);
// triage: a bound task counts as still open unless it is in this set (per the triage contract: non done/cancelled/failed is open).
// The full hub listing is ~30 MB and takes tens of seconds (3241 tasks, 2026-12-12).
const TRIAGE_FLEET_TIMEOUT_MS = 120000;
const TRIAGE_CLOSED_TASK_STATES = new Set(['done', 'cancelled', 'failed']);
// 問現況：命中任一關鍵字，或呼叫端帶 --status-question，純回答就必須附 --reading。
const STATUS_QUESTION_KEYWORDS = Object.freeze(['現況', '狀態', '進度', '讀數', '多少', '幾張', '幾筆', 'status', 'how many']);
const STATUS_QUESTION_RE = new RegExp(STATUS_QUESTION_KEYWORDS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i');
const EVIDENCE_HINT = '改用 7～40 位 hex 提交短碼、26 碼單號或訊息編號';

function envFromProcess() {
  return {
    AUTOPILOT_STATE_DIR: process.env.AUTOPILOT_STATE_DIR,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    HOME: process.env.HOME,
  };
}

function isValidUlid(v) {
  return typeof v === 'string' && ULID_RE.test(v);
}

function looksLikePath(ref) {
  return typeof ref === 'string' && (path.isAbsolute(ref) || ref.startsWith('./') || ref.startsWith('../') || ref.includes('/') || ref.includes('\\'));
}

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Creation time (ms) encoded in the first 10 chars of a ULID (fleet task and message ids are ULIDs). NaN when not a ULID. */
function ulidTimeMs(id) {
  if (!isValidUlid(id)) return NaN;
  let t = 0;
  for (const c of id.slice(0, 10).toUpperCase()) t = t * 32 + ULID_ALPHABET.indexOf(c);
  return t;
}

const FLEET_SHOW_TIMEOUT_MS = 15000;

/** `fleet task show <id> --json` via FLEET_BIN. { ok, task } | { ok:false, notFound } | { ok:false, unreadable, why } */
function fleetShow(id) {
  const r = spawnSync(process.env.FLEET_BIN || 'fleet', ['task', 'show', id, '--json'], { encoding: 'utf8', timeout: FLEET_SHOW_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) return { ok: false, unreadable: true, why: r.error.code === 'ETIMEDOUT' ? 'timeout' : r.error.message };
  if (r.status !== 0) {
    const err = `${r.stderr || ''}${r.stdout || ''}`;
    if (/no task\b|no task '|not found|unknown task|archived/i.test(err)) return { ok: false, notFound: true, why: err.trim().split('\n')[0] };
    return { ok: false, unreadable: true, why: err.trim().split('\n')[0] || `exit ${r.status}` };
  }
  try { return { ok: true, task: JSON.parse(r.stdout) }; } catch { return { ok: false, unreadable: true, why: 'unparseable JSON' }; }
}

function gitCommitMs(repo, sha) {
  const r = spawnSync('git', ['-C', repo, 'show', '-s', '--format=%ct', sha], { encoding: 'utf8', timeout: 15000 });
  if (r.error || r.status !== 0) return NaN;
  const n = Number(String(r.stdout).trim());
  return Number.isFinite(n) ? n * 1000 : NaN;
}

/**
 * Close evidence is a cwd commit (7–40 hex) or a 26-char task/message id, dated not before the ask.
 * A file path is never evidence. Returns null when accepted, else the refusal reason.
 */
function evidenceTimeRefusal(ref, askAtIso) {
  if (looksLikePath(ref)) return `檔案路徑不收；${EVIDENCE_HINT}`;
  const askMs = Date.parse(askAtIso);
  if (!Number.isFinite(askMs)) return 'ask has no usable time';
  let ms;
  if (SHA_RE.test(ref)) ms = gitCommitMs(process.cwd(), ref);
  else if (isValidUlid(ref)) ms = ulidTimeMs(ref);
  else return EVIDENCE_HINT;
  if (!Number.isFinite(ms)) return 'the artifact cannot be read back (unknown sha / repo)';
  if (ms < askMs) return `the artifact predates the ask (${new Date(ms).toISOString()} < ${askAtIso})`;
  return null;
}

function isValidEvidence(ref) {
  if (typeof ref !== 'string' || ref === '' || ref.trim() !== ref) return false;
  if (looksLikePath(ref)) return false;
  return SHA_RE.test(ref) || isValidUlid(ref);
}

function taskState(task) {
  return String(task && (task.state || task.status) || '').trim().toLowerCase();
}

// Legacy rows before the first row carrying an ask_id are ignored by every pm-ask view.
// Accepts parsed JSONL rows so the triage subcommand can point --register at another file; the
// undisposed predicate is the same as the `undisposed` subcommand: an ask whose id is not in the disposed set.
function loadStateFromRows(rawRows) {
  if (!rawRows || rawRows.length === 0) {
    return { asks: [], askById: new Map(), disposed: new Set(), repliesByAskId: new Map(), replyCutoffMs: null };
  }
  const cutoff = rawRows.findIndex((r) => typeof r.ask_id === 'string' && r.ask_id !== '');
  if (cutoff < 0) {
    return { asks: [], askById: new Map(), disposed: new Set(), repliesByAskId: new Map(), replyCutoffMs: null };
  }
  const rows = rawRows.slice(cutoff);
  const asks = [];
  const askById = new Map();
  const disposed = new Set();
  const repliesByAskId = new Map();
  let replyCutoffMs = null;
  for (let i = 0; i < rows.length; i += 1) {
    let r = typeof rows[i].text === 'string' ? { ...rows[i], text: maskSecrets(rows[i].text) } : rows[i];
    if (r.kind === 'ask' && typeof r.ask_id === 'string' && r.ask_id !== '' && !isHandoffResume(r.text) && !isInjected(r.text)) {
      const entry = { row: r, index: i };
      asks.push(entry);
      askById.set(r.ask_id, entry);
    } else if (r.kind === 'void') {
      if (typeof r.ask_id === 'string' && r.ask_id !== '') {
        for (let j = asks.length - 1; j >= 0; j -= 1) {
          if (asks[j].row.ask_id === r.ask_id) {
            asks.splice(j, 1);
            break;
          }
        }
        askById.delete(r.ask_id);
      } else if (asks.length > 0) {
        const removed = asks.pop();
        if (removed && removed.row && removed.row.ask_id) askById.delete(removed.row.ask_id);
      }
    } else if ((r.kind === 'reply' || r.kind === 'disposition') && typeof r.ask_id === 'string' && r.ask_id !== '') {
      // hooks/askpm-log.js writes the PM's answer as kind 'reply'; the older writer and hand-made rows use disposition + action 'reply'
      if (r.kind === 'reply') r = { ...r, action: 'reply' };
      if (r.action === 'close' || r.action === 'progress' || r.action === 'supersede' || r.action === 'answer' || r.action === 'duplicate') {
        disposed.add(r.ask_id);
      } else if (r.action === 'reply') {
        const list = repliesByAskId.get(r.ask_id) || [];
        list.push({ text: typeof r.text === 'string' ? r.text : '', at: r.at || null, index: i });
        repliesByAskId.set(r.ask_id, list);
        const ts = r.at ? Date.parse(r.at) : NaN;
        if (Number.isFinite(ts) && (replyCutoffMs === null || ts < replyCutoffMs)) {
          replyCutoffMs = ts;
        }
      }
    }
  }
  return { asks, askById, disposed, repliesByAskId, replyCutoffMs };
}

// Default-location wrapper: the register under the state dir (hooks/askpm-log readRows).
function loadState(env) {
  return loadStateFromRows(readRows(env));
}

function formatAge(atIso, nowMs) {
  const ts = Date.parse(atIso);
  if (!Number.isFinite(ts)) return '?';
  const diffMs = Math.max(0, nowMs - ts);
  const secs = Math.floor(diffMs / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(diffMs / 60000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(diffMs / 3600000);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function formatAskLine(row, nowMs, extra = {}) {
  const age = formatAge(extra.last_at || row.at, nowMs);
  const summary = (typeof row.text === 'string' ? row.text : '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const countTag = extra.count && extra.count > 1 ? ` (x${extra.count})` : '';
  const archivedTag = extra.archived ? ' [archived]' : '';
  return `${row.ask_id} ${age}${countTag}${archivedTag} ${summary}`;
}

function getScopeKey(row) {
  if (typeof row.operator === 'string' && row.operator !== '') {
    return `op:${row.operator}`;
  }
  if (typeof row.session_id === 'string' && row.session_id !== '') {
    return `sess:${row.session_id}`;
  }
  return 'default';
}

function isPrefixMatch(normA, normB) {
  if (!normA || !normB) return false;
  const shorter = normA.length <= normB.length ? normA : normB;
  const longer = normA.length <= normB.length ? normB : normA;
  return shorter.length >= MIN_PREFIX_LEN && longer.startsWith(shorter);
}

function mergeIntoGroup(existing, entry, nowMs) {
  const row = entry.row;
  const at = row.at || null;
  existing.count += 1;
  if (!existing.ask_ids.includes(row.ask_id)) {
    existing.ask_ids.push(row.ask_id);
  }
  if (at) {
    const atMs = Date.parse(at);
    const firstMs = existing.first_at ? Date.parse(existing.first_at) : NaN;
    const lastMs = existing.last_at ? Date.parse(existing.last_at) : NaN;
    if (!Number.isFinite(firstMs) || (Number.isFinite(atMs) && atMs < firstMs)) {
      existing.first_at = at;
    }
    if (!Number.isFinite(lastMs) || (Number.isFinite(atMs) && atMs >= lastMs)) {
      existing.last_at = at;
      existing.row = row;
      existing.index = entry.index;
    }
  }
  const finalLastMs = existing.last_at ? Date.parse(existing.last_at) : NaN;
  existing.archived = Number.isFinite(finalLastMs) ? (nowMs - finalLastMs) >= ARCHIVE_DAYS_MS : false;
}

function groupAsks(entries, nowMs = Date.now()) {
  const groups = [];
  const byKey = new Map();

  for (const entry of entries) {
    const row = entry.row;
    const scope = getScopeKey(row);
    const gk = typeof row.group_key === 'string' && row.group_key !== '' ? row.group_key : groupKey(row.text);
    const norm = normalizeQuestion(row.text);
    const at = row.at || null;
    const atMs = at ? Date.parse(at) : NaN;

    let existing = gk ? byKey.get(`${gk}::${scope}`) : null;
    if (!existing && norm.length >= MIN_PREFIX_LEN && Number.isFinite(atMs)) {
      for (const g of groups) {
        if (g.scope !== scope) continue;
        const gLastMs = g.last_at ? Date.parse(g.last_at) : NaN;
        if (!Number.isFinite(gLastMs) || Math.abs(atMs - gLastMs) > PREFIX_WINDOW_MS) continue;
        if (isPrefixMatch(norm, normalizeQuestion(g.row.text))) {
          existing = g;
          break;
        }
      }
    }

    if (!existing) {
      const lastMs = atMs;
      const grouped = {
        ...entry,
        scope,
        ask_ids: [row.ask_id],
        group_key: gk || null,
        count: 1,
        first_at: at,
        last_at: at,
        archived: Number.isFinite(lastMs) ? (nowMs - lastMs) >= ARCHIVE_DAYS_MS : false,
      };
      if (gk) byKey.set(`${gk}::${scope}`, grouped);
      groups.push(grouped);
    } else {
      mergeIntoGroup(existing, entry, nowMs);
    }
  }

  return groups;
}

function withGroupKey(row) {
  if (!row || typeof row !== 'object') return row;
  const gk = groupKey(row.text);
  if (!gk) return { ...row };
  return { ...row, group_key: gk };
}

function formatList(entries, nowMs = Date.now(), all = false) {
  if (entries.length === 0) return '';
  if (all) return entries.map((e) => formatAskLine(e.row, nowMs, e)).join('\n');
  const shown = entries.slice(0, MAX_VIEW_LINES).map((e) => formatAskLine(e.row, nowMs, e));
  if (entries.length > MAX_VIEW_LINES) {
    shown.push(`… ${entries.length - MAX_VIEW_LINES} more`);
  }
  return shown.join('\n');
}

function formatTaipeiTime(atIso) {
  const ts = Date.parse(atIso);
  if (!Number.isFinite(ts)) return '??-?? ??:??';
  const d = new Date(ts + 8 * 3600 * 1000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

function pickLatestReply(askIds, repliesByAskId) {
  let best = null;
  for (const id of askIds) {
    const list = repliesByAskId.get(id);
    if (!list) continue;
    for (const r of list) {
      if (!best) {
        best = r;
        continue;
      }
      const rMs = r.at ? Date.parse(r.at) : NaN;
      const bMs = best.at ? Date.parse(best.at) : NaN;
      if (Number.isFinite(rMs) && Number.isFinite(bMs)) {
        if (rMs > bMs || (rMs === bMs && r.index > best.index)) best = r;
      } else if (Number.isFinite(rMs) && !Number.isFinite(bMs)) {
        best = r;
      } else if (r.index > best.index) {
        best = r;
      }
    }
  }
  return best;
}

// PM 01M8N4VP (2026-11-30): a no-reply ask older than UNANSWERED_FRESH_MS leaves the open list as 舊紀錄.
// Asks answered in the asker's own session never get a linked reply in this log, so they must not sit as
// 未答 until the old 24 h window closes; a later linked reply still flips the row back to 已答.
const UNANSWERED_FRESH_MS = 3600 * 1000;

function statusOf(entry, disposed, repliesByAskId, replyCutoffMs, nowMs) {
  const row = entry.row;
  const askIds = entry.ask_ids || [row.ask_id];
  const latestReply = pickLatestReply(askIds, repliesByAskId);
  if (latestReply) return { status: '已答', latestReply };
  if (askIds.some((id) => disposed.has(id))) return { status: '已處置', latestReply: null };
  const askMs = Date.parse(entry.last_at || row.at);
  const fresh = Number.isFinite(askMs) && nowMs - askMs < UNANSWERED_FRESH_MS;
  // With a known first-linked-reply time, anything asked before it can never be linked (older writers stored replies without ask_id); on top of that, an ask with no linked reply for over an hour is treated as handled elsewhere.
  const isOld = replyCutoffMs === null ? !fresh : (Number.isFinite(askMs) && askMs < replyCutoffMs) || !fresh;
  return { status: isOld ? '舊紀錄' : '未答', latestReply: null };
}

function formatAnswerLine(entry, disposed, repliesByAskId, replyCutoffMs, nowMs) {
  const row = entry.row;
  const { status, latestReply } = statusOf(entry, disposed, repliesByAskId, replyCutoffMs, nowMs);
  const timeStr = formatTaipeiTime(entry.last_at || row.at);
  const summary = (typeof row.text === 'string' ? row.text : '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const countTag = entry.count && entry.count > 1 ? ` ×${entry.count}` : '';
  const answer = latestReply
    ? String(latestReply.text || '').split(/\r?\n/)[0].trim().slice(0, 60)
    : '（尚無答案）';
  return `${status}${countTag} ${timeStr} ${summary} ｜ ${answer}`;
}

function formatAnswersList(entries, disposed, repliesByAskId, replyCutoffMs, nowMs, all = false) {
  if (entries.length === 0) return '';
  if (all) return entries.map((e) => formatAnswerLine(e, disposed, repliesByAskId, replyCutoffMs, nowMs)).join('\n');
  const shown = entries.slice(0, MAX_VIEW_LINES).map((e) => formatAnswerLine(e, disposed, repliesByAskId, replyCutoffMs, nowMs));
  if (entries.length > MAX_VIEW_LINES) {
    shown.push(`… ${entries.length - MAX_VIEW_LINES} more`);
  }
  return shown.join('\n');
}

function answerRecord(entry, disposed, repliesByAskId, replyCutoffMs, nowMs) {
  const row = entry.row;
  const { status, latestReply } = statusOf(entry, disposed, repliesByAskId, replyCutoffMs, nowMs);
  return {
    status,
    count: entry.count || 1,
    at: entry.last_at || row.at,
    ask: (typeof row.text === 'string' ? row.text : '').replace(/\s+/g, ' ').trim(),
    answer: latestReply ? String(latestReply.text || '') : null,
  };
}

function listOutput(env, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const { asks, disposed, repliesByAskId, replyCutoffMs } = loadState(env);
  const selected = opts.open ? asks.filter((e) => !disposed.has(e.row.ask_id)) : asks;
  const grouped = groupAsks(selected, nowMs);
  if (opts.answers) {
    const shown = opts.open
      ? grouped.filter((e) => statusOf(e, disposed, repliesByAskId, replyCutoffMs, nowMs).status !== '舊紀錄')
      : grouped;
    // Newest first: the 30-line cap must cut the oldest rows, not the ones the operator asked today.
    const newestFirst = [...shown].sort((a, b) => (Date.parse(b.last_at || b.row.at) || 0) - (Date.parse(a.last_at || a.row.at) || 0));
    if (opts.json) return JSON.stringify(newestFirst.map((e) => answerRecord(e, disposed, repliesByAskId, replyCutoffMs, nowMs)));
    return formatAnswersList(newestFirst, disposed, repliesByAskId, replyCutoffMs, nowMs, opts.all);
  }
  // --json without --answers: untruncated records of the same grouped rows, without any ask text.
  if (opts.json) {
    return JSON.stringify(grouped.map((e) => ({
      ask_id: e.row.ask_id,
      at: e.last_at || e.row.at || null,
      status: statusOf(e, disposed, repliesByAskId, replyCutoffMs, nowMs).status,
    })));
  }
  return formatList(grouped, nowMs, opts.all);
}

function overdueOutput(env, hours = 24, nowMs = Date.now()) {
  const { asks, disposed } = loadState(env);
  const cutoffMs = hours * 3600 * 1000;
  const selected = asks.filter((e) => {
    if (disposed.has(e.row.ask_id)) return false;
    const ts = Date.parse(e.row.at);
    if (!Number.isFinite(ts)) return false;
    return (nowMs - ts) > cutoffMs;
  });
  return formatList(selected, nowMs);
}

function usageError(msg) {
  const err = new Error(msg);
  err.exitCode = 2;
  return err;
}

// --- triage ---

function taskIdOf(t) {
  return String((t && (t.task_id || t.id || t.ulid)) || '').trim();
}

function taskTitleOf(t) {
  return String((t && (t.title || t.name)) || '');
}

// Parse an askpm.jsonl register file the same way readRows parses the default location:
// skip blank/invalid lines, keep only schema-matching rows. A missing/unreadable explicit path is an error.
function readRegisterRows(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw usageError(`pm-ask triage: cannot read --register ${file} (${(err && err.code) || err.message})`);
  }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || row.schema !== SCHEMA) continue;
    rows.push(row);
  }
  return rows;
}

function tasksFromJson(text, origin) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw usageError(`pm-ask triage: ${origin} is not valid JSON`); }
  const arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.tasks)) ? parsed.tasks : null;
  if (!arr) throw usageError(`pm-ask triage: ${origin} must be a JSON array of tasks (or an object with a "tasks" array)`);
  return arr.filter((t) => t && typeof t === 'object');
}

function readTasksJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw usageError(`pm-ask triage: cannot read --tasks-json ${file} (${(err && err.code) || err.message})`);
  }
  return tasksFromJson(raw, `--tasks-json ${file}`);
}

// Default hub source: one `fleet tasks --all --json` call, same style as fleetShow (FLEET_BIN, timeout).
// Triage refuses to run on an unreadable hub rather than report every ask as 沒綁單.
function fetchHubTasks() {
  const r = spawnSync(process.env.FLEET_BIN || 'fleet', ['tasks', '--all', '--json'], { encoding: 'utf8', timeout: TRIAGE_FLEET_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw usageError(`pm-ask triage: fleet unreadable (${r.error.code === 'ETIMEDOUT' ? 'timeout' : r.error.message})`);
  if (r.status !== 0) {
    const why = `${r.stderr || r.stdout || ''}`.trim().split('\n')[0] || `exit ${r.status}`;
    throw usageError(`pm-ask triage: fleet unreadable (${why})`);
  }
  return tasksFromJson(r.stdout, 'fleet tasks --all --json');
}

/**
 * One row per undisposed ask. Binding is deterministic: a task is bound when its title contains the
 * ask_id string (e.g. `ask a-6083375b`); several tasks may bind one ask. Advice:
 *   可關 — bound, and every bound task is done; evidence is the newest bound task (by ULID timestamp);
 *   綁跑中單 — bound, and at least one bound task is not done/cancelled/failed; take one such task;
 *   沒綁單 — nothing bound (also when the bound tasks are all cancelled/failed).
 * Output carries only ask_id, task ids, states and advice — never the ask text.
 * Negative control: if the title match below were changed to never bind, every row in
 * scripts/pm-ask.test.js ("triage ...") would read 沒綁單 and the 可關 / 綁跑中單 assertions would go red.
 */
function triageRows(asks, disposed, tasks) {
  const rows = [];
  for (const entry of asks) {
    const askId = entry.row.ask_id;
    if (disposed.has(askId)) continue;
    const bound = tasks.filter((t) => taskTitleOf(t).includes(askId));
    const taskIds = bound.map(taskIdOf);
    const states = bound.map(taskState);
    let advice = '沒綁單';
    let evidence = null;
    if (bound.length > 0) {
      if (bound.every((t) => taskState(t) === 'done')) {
        advice = '可關';
        let best = null;
        for (const t of bound) {
          const ms = ulidTimeMs(taskIdOf(t));
          if (!best) { best = t; continue; }
          const bestMs = ulidTimeMs(taskIdOf(best));
          if (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs)) best = t;
        }
        evidence = taskIdOf(best);
      } else {
        const open = bound.find((t) => !TRIAGE_CLOSED_TASK_STATES.has(taskState(t)));
        if (open) {
          advice = '綁跑中單';
          evidence = taskIdOf(open);
        }
      }
    }
    rows.push({ ask_id: askId, tasks: taskIds, states, advice, evidence });
  }
  return rows;
}

// Print-only: the batch lines are ready to paste, triage itself never disposes anything.
function triageOutput(env, { register, tasksJson, json } = {}) {
  const rawRows = register ? readRegisterRows(register) : readRows(env);
  const { asks, disposed } = loadStateFromRows(rawRows);
  const tasks = tasksJson ? readTasksJsonFile(tasksJson) : fetchHubTasks();
  const rows = triageRows(asks, disposed, tasks);
  const closeRows = rows.filter((r) => r.advice === '可關');
  const progressRows = rows.filter((r) => r.advice === '綁跑中單');
  const unbound = rows.length - closeRows.length - progressRows.length;
  const closeCmd = closeRows.map((r) => `node scripts/pm-ask.js close ${r.ask_id} --evidence ${r.evidence}`).join('; ');
  const progressCmd = progressRows.map((r) => `node scripts/pm-ask.js progress ${r.ask_id} --task ${r.evidence}`).join('; ');
  if (json) {
    return JSON.stringify({
      rows: rows.map((r) => ({ ask_id: r.ask_id, tasks: r.tasks, states: r.states, advice: r.advice })),
      close_cmd: closeCmd,
      progress_cmd: progressCmd,
      counts: { close: closeRows.length, progress: progressRows.length, unbound },
    });
  }
  const lines = rows.map((r) => [
    r.ask_id,
    r.tasks.length > 0 ? r.tasks.join(',') : '-',
    r.states.length > 0 ? r.states.join(',') : '-',
    r.advice,
  ].join('\t'));
  lines.push(`可關（${closeRows.length} 筆）${closeCmd ? `：${closeCmd}` : ''}`);
  lines.push(`綁跑中單（${progressRows.length} 筆）${progressCmd ? `：${progressCmd}` : ''}`);
  lines.push(`沒綁單 ${unbound} 筆`);
  return lines.join('\n');
}

function runCommand(argv, env = envFromProcess(), nowMs = Date.now()) {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    if (!cmd) throw usageError('pm-ask: missing subcommand (close|progress|answer|duplicate|supersede|list|triage|undisposed|overdue|where)');
    return [
      'Usage:',
      '  pm-ask.js close <ask_id> --evidence <sha|26-char id>',
      '  pm-ask.js progress <ask_id> --task <ulid>',
      '  pm-ask.js answer <ask_id> [--reading <line>] [--status-question]',
      '  pm-ask.js duplicate <ask_id> --of <ask_id|ulid>',
      '  pm-ask.js supersede <old_id> <new_id>',
      '  pm-ask.js list [--open] [--answers] [--json] [--all]',
      '  pm-ask.js triage [--register <askpm.jsonl>] [--tasks-json <file>] [--json]',
      '  pm-ask.js undisposed',
      '  pm-ask.js overdue [--hours 24]',
      '  pm-ask.js purge-injected [--drop-prefix <text>]... [--apply]',
    ].join('\n');
  }

  const rest = argv.slice(1);

  if (cmd === 'close') {
    let askId = null;
    let evidence = null;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--evidence') {
        if (i + 1 >= rest.length) throw usageError('pm-ask close: --evidence requires a value');
        evidence = rest[++i];
      } else if (arg.startsWith('--evidence=')) {
        evidence = arg.slice('--evidence='.length);
      } else if (arg.startsWith('-')) {
        throw usageError(`pm-ask close: unknown option ${arg}`);
      } else if (askId === null) {
        askId = arg;
      } else {
        throw usageError(`pm-ask close: unexpected argument ${arg}`);
      }
    }
    if (!askId) throw usageError('pm-ask close: missing <ask_id>');
    if (!evidence) throw usageError('pm-ask close: missing --evidence <ref>');
    if (looksLikePath(evidence)) throw usageError(`pm-ask close: --evidence refused: 檔案路徑不收；${EVIDENCE_HINT}`);
    if (!isValidEvidence(evidence)) throw usageError(`pm-ask close: invalid --evidence "${evidence}"; ${EVIDENCE_HINT}`);
    const { askById } = loadState(env);
    if (!askById.has(askId)) throw usageError(`pm-ask close: unknown ask_id ${askId}`);
    const evRefusal = evidenceTimeRefusal(evidence, askById.get(askId).row.at);
    if (evRefusal) throw usageError(`pm-ask close: --evidence refused: ${evRefusal}`);
    append(env, {
      schema: SCHEMA,
      kind: 'disposition',
      at: new Date().toISOString(),
      ask_id: askId,
      action: 'close',
      evidence,
    });
    return `closed ${askId}`;
  }

  if (cmd === 'progress') {
    let askId = null;
    let task = null;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--task') {
        if (i + 1 >= rest.length) throw usageError('pm-ask progress: --task requires a value');
        task = rest[++i];
      } else if (arg.startsWith('--task=')) {
        task = arg.slice('--task='.length);
      } else if (arg.startsWith('-')) {
        throw usageError(`pm-ask progress: unknown option ${arg}`);
      } else if (askId === null) {
        askId = arg;
      } else {
        throw usageError(`pm-ask progress: unexpected argument ${arg}`);
      }
    }
    if (!askId) throw usageError('pm-ask progress: missing <ask_id>');
    if (!task) throw usageError('pm-ask progress: missing --task <ulid>');
    if (!isValidUlid(task)) throw usageError(`pm-ask progress: invalid --task ULID "${task}"`);
    const { askById } = loadState(env);
    if (!askById.has(askId)) throw usageError(`pm-ask progress: unknown ask_id ${askId}`);
    const shown = fleetShow(task);
    if (shown.notFound) throw usageError(`pm-ask progress: task ${task} does not exist (${shown.why})`);
    if (shown.unreadable) throw usageError(`pm-ask progress: fleet unreadable (${shown.why}); task ${task} 讀不到，未綁單`);
    const st = taskState(shown.task);
    if (CLOSED_TASK_STATES.has(st)) throw usageError(`pm-ask progress: task ${task} 已結（${st}）`);
    append(env, {
      schema: SCHEMA,
      kind: 'disposition',
      at: new Date().toISOString(),
      ask_id: askId,
      action: 'progress',
      task,
    });
    return `progress ${askId} -> ${task}`;
  }

  if (cmd === 'answer') {
    let askId = null;
    let reading = null;
    let statusQuestion = false;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--reading') {
        if (i + 1 >= rest.length) throw usageError('pm-ask answer: --reading requires a value');
        reading = rest[++i];
      } else if (arg.startsWith('--reading=')) {
        reading = arg.slice('--reading='.length);
      } else if (arg === '--status-question') {
        statusQuestion = true;
      } else if (arg.startsWith('-')) {
        throw usageError(`pm-ask answer: unknown option ${arg}`);
      } else if (askId === null) {
        askId = arg;
      } else {
        throw usageError(`pm-ask answer: unexpected argument ${arg}`);
      }
    }
    if (!askId) throw usageError('pm-ask answer: missing <ask_id>');
    const { askById } = loadState(env);
    const entry = askById.get(askId);
    if (!entry) throw usageError(`pm-ask answer: unknown ask_id ${askId}`);
    const text = typeof entry.row.text === 'string' ? entry.row.text : '';
    const needsReading = statusQuestion || STATUS_QUESTION_RE.test(text);
    if (needsReading && (typeof reading !== 'string' || reading.trim() === '')) {
      throw usageError('pm-ask answer: 問現況必須帶 --reading <讀數文字或指令輸出的一行>');
    }
    if (typeof reading === 'string' && /[\r\n]/.test(reading)) {
      throw usageError('pm-ask answer: --reading 只能是一行');
    }
    append(env, {
      schema: SCHEMA,
      kind: 'disposition',
      at: new Date().toISOString(),
      ask_id: askId,
      action: 'answer',
      ...(typeof reading === 'string' && reading !== '' ? { reading } : {}),
      ...(statusQuestion ? { status_question: true } : {}),
    });
    return `answered ${askId}`;
  }

  if (cmd === 'duplicate') {
    let askId = null;
    let ofId = null;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--of') {
        if (i + 1 >= rest.length) throw usageError('pm-ask duplicate: --of requires a value');
        ofId = rest[++i];
      } else if (arg.startsWith('--of=')) {
        ofId = arg.slice('--of='.length);
      } else if (arg.startsWith('-')) {
        throw usageError(`pm-ask duplicate: unknown option ${arg}`);
      } else if (askId === null) {
        askId = arg;
      } else {
        throw usageError(`pm-ask duplicate: unexpected argument ${arg}`);
      }
    }
    if (!askId) throw usageError('pm-ask duplicate: missing <ask_id>');
    if (!ofId) throw usageError('pm-ask duplicate: missing --of <ask_id|ulid>');
    if (askId === ofId) throw usageError(`pm-ask duplicate: --of must differ from ${askId}`);
    const { askById } = loadState(env);
    if (!askById.has(askId)) throw usageError(`pm-ask duplicate: unknown ask_id ${askId}`);
    if (askById.has(ofId)) {
      /* existing ask */
    } else if (isValidUlid(ofId)) {
      const shown = fleetShow(ofId);
      if (shown.notFound) throw usageError(`pm-ask duplicate: ${ofId} 不是已知的 ask，fleet 也沒有這張單（${shown.why}）`);
      if (shown.unreadable) throw usageError(`pm-ask duplicate: fleet unreadable (${shown.why}); ${ofId} 讀不到`);
    } else {
      throw usageError('pm-ask duplicate: --of 要是 ask_id 或 26 碼單號');
    }
    append(env, {
      schema: SCHEMA,
      kind: 'disposition',
      at: new Date().toISOString(),
      ask_id: askId,
      action: 'duplicate',
      duplicate_of: ofId,
    });
    return `duplicate ${askId} -> ${ofId}`;
  }

  if (cmd === 'supersede') {
    const positional = [];
    for (const arg of rest) {
      if (arg.startsWith('-')) throw usageError(`pm-ask supersede: unknown option ${arg}`);
      positional.push(arg);
    }
    if (positional.length !== 2) throw usageError('pm-ask supersede: requires <old_id> <new_id>');
    const [oldId, newId] = positional;
    if (oldId === newId) throw usageError(`pm-ask supersede: old and new must differ (${oldId})`);
    const { askById } = loadState(env);
    const oldEntry = askById.get(oldId);
    if (!oldEntry) throw usageError(`pm-ask supersede: unknown ask_id ${oldId}`);
    const newEntry = askById.get(newId);
    if (!newEntry) throw usageError(`pm-ask supersede: unknown ask_id ${newId}`);
    const tOld = Date.parse(oldEntry.row.at);
    const tNew = Date.parse(newEntry.row.at);
    const isNewer = (Number.isFinite(tOld) && Number.isFinite(tNew))
      ? (tNew > tOld || (tNew === tOld && newEntry.index > oldEntry.index))
      : (newEntry.index > oldEntry.index);
    if (!isNewer) throw usageError(`pm-ask supersede: ${newId} is not newer than ${oldId}`);
    append(env, {
      schema: SCHEMA,
      kind: 'disposition',
      at: new Date().toISOString(),
      ask_id: oldId,
      action: 'supersede',
      superseded_by: newId,
    });
    return `superseded ${oldId} -> ${newId}`;
  }

  if (cmd === 'list') {
    let openOnly = false;
    let answers = false;
    let json = false;
    let all = false;
    for (const arg of rest) {
      if (arg === '--open') openOnly = true;
      else if (arg === '--answers') answers = true;
      else if (arg === '--json') json = true;
      else if (arg === '--all') all = true;
      else throw usageError(`pm-ask list: unknown argument ${arg}`);
    }
    return listOutput(env, { open: openOnly, answers, json, all, nowMs });
  }

  if (cmd === 'triage') {
    let register = null;
    let tasksJson = null;
    let json = false;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--register') {
        if (i + 1 >= rest.length) throw usageError('pm-ask triage: --register requires a value');
        register = rest[++i];
      } else if (arg.startsWith('--register=')) {
        register = arg.slice('--register='.length);
      } else if (arg === '--tasks-json') {
        if (i + 1 >= rest.length) throw usageError('pm-ask triage: --tasks-json requires a value');
        tasksJson = rest[++i];
      } else if (arg.startsWith('--tasks-json=')) {
        tasksJson = arg.slice('--tasks-json='.length);
      } else if (arg === '--json') {
        json = true;
      } else {
        throw usageError(`pm-ask triage: unknown argument ${arg}`);
      }
    }
    return triageOutput(env, { register, tasksJson, json });
  }

  if (cmd === 'undisposed') {
    if (rest.length) throw usageError(`pm-ask undisposed: unknown argument ${rest[0]}`);
    const { asks, disposed } = loadState(env);
    let n = 0;
    for (const e of asks) if (!disposed.has(e.row.ask_id)) n += 1;
    return `未處置 ask 數為 ${n}`;
  }

  if (cmd === 'where') {
    const { isEnabled } = require('../hooks/_shared/opt-in');
    const { logFile } = require('../hooks/askpm-log');
    const rows = readRows(env) || [];
    const asks = rows.filter((r) => r.kind === 'ask');
    const last = asks.length > 0 ? asks[asks.length - 1].at : '（無）';
    return [
      `file ${logFile(env)}`,
      `hook_enabled ${isEnabled('askpm-log') ? 'yes' : 'no'}（開法：~/.autopilot/config.json 設 hooks.askpm-log=true，或 AUTOPILOT_HOOK_ASKPM_LOG=1）`,
      `rows ${rows.length} asks ${asks.length} last_ask_at ${asks.length > 0 ? formatTaipeiTime(last) + ' 台北' : last}`,
    ].join('\n');
  }
  if (cmd === 'overdue') {
    let hours = 24;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--hours') {
        if (i + 1 >= rest.length) throw usageError('pm-ask overdue: --hours requires a value');
        const raw = rest[++i];
        const parsed = Number(raw);
        if (raw.trim() === '' || !Number.isFinite(parsed) || parsed < 0) {
          throw usageError(`pm-ask overdue: invalid --hours "${raw}"`);
        }
        hours = parsed;
      } else if (arg.startsWith('--hours=')) {
        const raw = arg.slice('--hours='.length);
        const parsed = Number(raw);
        if (raw.trim() === '' || !Number.isFinite(parsed) || parsed < 0) {
          throw usageError(`pm-ask overdue: invalid --hours "${raw}"`);
        }
        hours = parsed;
      } else {
        throw usageError(`pm-ask overdue: unknown argument ${arg}`);
      }
    }
    return overdueOutput(env, hours, nowMs);
  }

  if (cmd === 'purge-injected') {
    const dropPrefixes = [];
    let apply = false;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--drop-prefix') {
        if (i + 1 >= rest.length) throw usageError('pm-ask purge-injected: --drop-prefix requires a value');
        dropPrefixes.push(rest[++i]);
      } else if (arg.startsWith('--drop-prefix=')) {
        dropPrefixes.push(arg.slice('--drop-prefix='.length));
      } else if (arg === '--apply') {
        apply = true;
      } else {
        throw usageError(`pm-ask purge-injected: unknown argument ${arg}`);
      }
    }
    return purgeInjected(env, { dropPrefixes, apply });
  }

  throw usageError(`pm-ask: unknown subcommand ${cmd}`);
}

function planPurge(raw, dropPrefixes) {
  const lines = raw.split('\n');
  const parsed = lines.map((line) => {
    if (!line) return null;
    try { return JSON.parse(line); } catch { return null; }
  });
  const totalRows = lines.filter((l) => l.length > 0).length;

  const voidedAskLines = new Set();
  const voidLineToAskLine = new Map();
  let lastAskLine = -1;
  for (let i = 0; i < parsed.length; i += 1) {
    const r = parsed[i];
    if (!r) continue;
    if (r.kind === 'ask') {
      lastAskLine = i;
    } else if (r.kind === 'void') {
      if (typeof r.ask_id === 'string' && r.ask_id !== '') {
        for (let j = i - 1; j >= 0; j -= 1) {
          if (parsed[j] && parsed[j].kind === 'ask' && parsed[j].ask_id === r.ask_id) {
            voidedAskLines.add(j);
            voidLineToAskLine.set(i, j);
            break;
          }
        }
      } else if (lastAskLine >= 0) {
        voidedAskLines.add(lastAskLine);
        voidLineToAskLine.set(i, lastAskLine);
      }
    }
  }

  const removedAskLines = new Set();
  const removedAskIds = new Set();
  for (let i = 0; i < parsed.length; i += 1) {
    const r = parsed[i];
    if (!r || r.kind !== 'ask') continue;
    const typed = typedText(r.text);
    const dropByPrefix = dropPrefixes.some((p) => typed.startsWith(p));
    if (voidedAskLines.has(i) || isInjected(r.text) || dropByPrefix) {
      removedAskLines.add(i);
      if (typeof r.ask_id === 'string' && r.ask_id !== '') {
        removedAskIds.add(r.ask_id);
      }
    }
  }

  const removedLines = new Set(removedAskLines);
  let inRemovedAsk = false;
  for (let i = 0; i < parsed.length; i += 1) {
    const r = parsed[i];
    if (!r) continue;
    if (r.kind === 'ask') {
      inRemovedAsk = removedAskLines.has(i);
      continue;
    }
    if (r.kind === 'turn') {
      inRemovedAsk = false;
      continue;
    }
    if (typeof r.ask_id === 'string' && r.ask_id !== '') {
      if ((r.kind === 'reply' || r.kind === 'disposition' || r.kind === 'void') && removedAskIds.has(r.ask_id)) {
        removedLines.add(i);
      }
    } else if (r.kind === 'void') {
      const targetAsk = voidLineToAskLine.get(i);
      if (targetAsk !== undefined && removedAskLines.has(targetAsk)) {
        removedLines.add(i);
      }
    } else if (r.kind === 'reply' && inRemovedAsk) {
      removedLines.add(i);
    }
  }

  return { lines, removedLines, removedAsks: removedAskLines.size, totalRows };
}

function purgeInjected(env, { dropPrefixes = [], apply = false } = {}) {
  const file = logFile(env);
  if (!apply) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return 'would remove 0 rows (0 asks) of 0'; }
    const { removedLines, removedAsks, totalRows } = planPurge(raw, dropPrefixes);
    return `would remove ${removedLines.size} rows (${removedAsks} asks) of ${totalRows}`;
  }
  const dir = stateDir(env);
  return withWriteLock(
    { storeDir: dir, lockFile: path.join(dir, 'askpm.jsonl.lock'), name: 'askpm' },
    () => {
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch { return 'removed 0 rows (0 asks) of 0'; }
      const { lines, removedLines, removedAsks, totalRows } = planPurge(raw, dropPrefixes);
      const bak = `${file}.bak.${Date.now()}`;
      fs.copyFileSync(file, bak);
      const kept = lines.filter((_, idx) => !removedLines.has(idx));
      let out = kept.join('\n');
      if (raw.endsWith('\n') && out.length > 0 && !out.endsWith('\n')) out += '\n';
      const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, out, { encoding: 'utf8', mode: fs.statSync(file).mode });
      fs.renameSync(tmp, file);
      return [
        `removed ${removedLines.size} rows (${removedAsks} asks) of ${totalRows}`,
        `backup ${bak}`,
        `restore: cp ${bak} ${file}`,
      ].join('\n');
    },
  );
}

function main() {
  try {
    const fixedNow = Date.parse(process.env.AUTOPILOT_PM_ASK_NOW || '');
    const out = runCommand(process.argv.slice(2), undefined, Number.isFinite(fixedNow) ? fixedNow : undefined);
    if (out) process.stdout.write(`${out}\n`);
  } catch (err) {
    process.stderr.write(`${err && err.message ? err.message : String(err)}\n`);
    process.exit(err && typeof err.exitCode === 'number' ? err.exitCode : 2);
  }
}

if (require.main === module) main();

module.exports = {
  isValidEvidence,
  isValidUlid,
  ulidTimeMs,
  loadState,
  groupAsks,
  withGroupKey,
  formatAge,
  formatAskLine,
  formatList,
  listOutput,
  overdueOutput,
  runCommand,
};
