#!/usr/bin/env node
'use strict';
// dispatch-status — mid-run observability for hetero dispatches (Stage 1 of the
// dispatch-observability plan; BACKLOG "Dispatch observability Stage 1").
//
// PROBLEM: dispatch-hetero.sh / dispatch-review.sh are fire-and-forget — the run's
// identity (log path, worktree, cgroup scope) only surfaced in the FINAL JSON, so
// depth-0 could not locate, watch, or liveness-probe a run mid-flight. The worker
// event stream is ALREADY streamed to a log file live (run_worker `> "$LOG" 2>&1`);
// this tool parses that stream + probes liveness, and the dispatchers now emit a
// START-time run manifest under the dispatch-runs directory (scripts/lib/runtime-paths.js) that names it.
//
// TRUST BOUNDARY (unchanged): everything here is SCHEDULING telemetry, derived from
// the harness event stream / kernel lock / cgroup / git — NEVER from worker
// self-report, and NEVER a verdict input. Artifact verification and fail-closed
// verdict rails are untouched by this tool.
//
// USAGE:
//   dispatch-status.js --run <run-id> [--dir <manifest-dir>] [--stall-secs N]
//   dispatch-status.js --log <path> [--manifest <path>] [--stall-secs N]
//   dispatch-status.js --log <path> --summary [--format F]    # parse-only, no liveness
//   dispatch-status.js --log <path> --usage-only [--format F] # ONE line: usage object or `null`
//   dispatch-status.js --log <path> --agy-envelope             # strict {response,usage}
//   dispatch-status.js --list [--dir <manifest-dir>]
//   dispatch-status.js --alive <run-id> [--alive <run-id>]... [--dir <manifest-dir>]
//   --alive: only `alive` of each run, one {"run_id","alive"} line per --alive, in order, written as soon as it is known
//   (a caller that cuts the call keeps the lines already out). Same value as --run, but the log and the worktree are
//   never read. A manifest that cannot be read gives null. Exit 0.
//   dispatch-status.js --mismatches [--dir <manifest-dir>] [--json]
//   --mismatches: runs whose outcome_mismatch is non-null. --json prints an array. Exit 0.
//   dispatch-status.js --reconcile [--dir <manifest-dir>]
//   --reconcile: {ordinary, fell_back, unreadable}. A non-array object fell_back counts only
//   as fell_back. JSON that does not parse counts unreadable. A plan_review_panel_manifest
//   is skipped. --list row keys are unchanged.
//   dispatch-status.js --panels [--dir <manifest-dir>]        # plan-review PANEL progress (newest 10; --limit <n|all>)
//   dispatch-status.js --panel <file|prefix> [--dir <dir>]    # one panel's seat table
//   --panels/--panel: renders panel-<key>-gN manifests written by dispatch-plan-review
//   (v2.34.31): per-seat status/attempt, in-flight elapsed, deadline remaining, plus
//   owner_alive (three-state: true/false/null=unknowable) — a dead owner downgrades
//   in_flight seats to in_flight_stale. Read-only.
//   dispatch-status.js --reap [--days N] [--dir <manifest-dir>] [--dry-run]
//   --reap: retention reaper for the runs dir — deletes not-live manifests older than
//   --days (default 7). Its failure-kept worktree is removed only when
//   scripts/lib/safe-delete.js judges it merged to remote origin develop/main, clean,
//   and unused (re-judged before delete); otherwise it is listed with reasons and the
//   manifest is kept. A live run is never touched. See the reapRuns() header for policy.
//   --format codex-chrome|jsonl|jsonl-opencode|pi-rpc|agy-json|plain|auto — the DISPATCHER-declared stream format
//   (manifest `log_format` when reading via --run). Telemetry parsing trusts the
//   declaration, never content sniffing: a worker's own output can contain JSON
//   lines, and sniffing would promote that self-report into telemetry. 'auto'
//   (bare --log with no declaration) is for ad-hoc diagnostics only.
//
// OUTPUT (status mode), one JSON object:
//   { schema, run_id, role, runner, model, phase: "running"|"exited"|"unknown",
//     alive: bool|null, liveness: {lock, pid, scope}, log: {path, exists, bytes,
//     mtime_age_s}, last_event_age_s, events, tool_calls, last_action,
//     files_touched, tokens, usage_source, final_status, tip_verify, verify_verdict, tip_verify_source,
//     stall, outcome_mismatch, manifest }
//   outcome_mismatch is ended_no_commit | commit_marked_failed | commit_unverified | null.
//   tip_verify is pass|fail|timeout|no_source|skipped_by_flag or null.
//   verify_verdict is {kind: tested|syntax_only|not_verified, cause, count, text} or null.
//   tip_verify_source is flag|brief|repo_config or null, and only when tip_verify
//   is pass, fail, or timeout. A missing or unknown token is null.
//   --list row keys are unchanged.
//   Telemetry fields are null when the log format carries no such signal — the
//   parser NEVER fabricates a value ("telemetry unavailable" is an honest answer).
//   files_touched is git-artifact-derived (worktree status/diff), not log-derived.
//
// LOG FORMAT DETECTION (auto): codex-chrome (header "OpenAI Codex v…"; sections
//   user/exec/codex/thinking; trailing "tokens used" + number — empirically
//   captured from codex v0.144.0, see hooks/tests/fixtures/dispatch-status/),
//   jsonl (≥1 parseable JSON line early — generic key scan, not vendor-schema
//   specific), else plain (legacy/ad-hoc text and cc-shim → events/tokens null).
//
// LIVENESS (advisory ordering — lock is primary, pid weakest):
//   lock  — flock(1) -n probe on the worktree lifetime lock (same contract as
//           lib/worktree-reap.sh _wt_is_live; survives dispatcher detach since the
//           detached child inherits the fd). "held" ⇒ live.
//   scope — systemctl --user is-active <scope_unit> (inline cgroup path only).
//   pid   — kill-0; in detach mode the manifest pid is rewritten by the child.
//   alive = any positive signal; all probes unavailable ⇒ alive:null / "unknown".
//
// EXIT: 0 ok (including exited/unknown phases) ; 2 usage error ; 3 manifest/log
//   not found. --usage-only ALWAYS prints `null` on any internal failure and
//   exits 0 (it is embedded in dispatch-hetero's emit path — must never break it).

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const runtimePaths = require('./lib/runtime-paths');
const { logWorktreeRemoval } = require('./lib/worktree-removal-log');
const { cleanGitEnv } = require('../src/status/git-env');
const safeDelete = require('./lib/safe-delete');

const DEFAULT_STALL_SECS = 180;
const TIP_VERIFY_VALUES = new Set(['pass', 'fail', 'timeout', 'no_source', 'skipped_by_flag']);
const TIP_VERIFY_OBJECT = new Set(['pass', 'fail', 'timeout']);
const TIP_VERIFY_SOURCES = new Set(['flag', 'brief', 'repo_config']);
const FILES_TOUCHED_CAP = 50;
const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;
// Success / failure classes used only to cross-read final_status against a commit.
// Any non-empty final_status is already treated as terminal in this file (ended / result_written).
const SUCCESS_FINAL_STATUSES = new Set(['completed', 'committed', 'done', 'ok', 'success']);
const FAILURE_FINAL_STATUSES = new Set(['failed', 'timeout', 'precondition_failed', 'verify_failed', 'failure', 'verify_timeout']);
// Runners whose CLI prints nothing until it finishes (`claude -p`, kimi `-p --output-format text`, anthropic-compatible / claude-native review calls): a quiet log is normal for them, so "quiet for stallSecs" proves nothing.
// A review-role dispatch on any runner but codex also writes its plain log at the end (dispatch-review.sh declares log_format plain
// for every non-codex runner). opencode / grok / cursor implementers stream events and keep the quiet-log rule.
const ONE_SHOT_RUNNERS = new Set(['cc-shim', 'claude-native', 'anthropic-compatible', 'kimi']);
// Wall used when the manifest records no timeout_seconds (dispatch-review manifests carry none): the observed 5-15 minute range.
const ONE_SHOT_DEFAULT_WALL_SECS = 900;
function isOneShotRunner(manifest) {
  if (!manifest) return false;
  if (ONE_SHOT_RUNNERS.has(manifest.runner)) return true;
  return manifest.role === 'reviewer' && manifest.log_format === 'plain' && manifest.runner !== 'codex' && manifest.runner !== 'pi';
}
// Seconds of log silence after which a live run counts as stalled. Streaming runners: the caller's stallSecs. One-shot runners: the
// dispatch's own timeout (never lower than stallSecs): alive and inside its timeout is not a stall; past it, it is.
function stallLimitSecs(manifest, stallSecs) {
  if (!isOneShotRunner(manifest)) return stallSecs;
  const t = Number(manifest.timeout_seconds);
  const wall = Number.isFinite(t) && t > 0 ? t : ONE_SHOT_DEFAULT_WALL_SECS;
  return Math.max(wall, stallSecs);
}

// --- requireable cores (CPU4 S4: in-process callers) -----------------------------
// The `--list` and `--run` reads, as functions instead of a node process per call. The watcher used to spawn
// `node dispatch-status.js --list` every tick (one node boot per 10 s); a resident caller calls these instead.
// The CLI argv contract below is unchanged and stays the only thing that writes to stdout/stderr: these return
// values, so an in-process caller never inherits a writer. `env` defaults to process.env for the same reason
// `manifestDir` defaults that way — the CLI passes nothing and reads the ambient environment.

// Every manifest in the runs dir as one list row, sorted by started_at. { dir, rows } on success,
// { dir: null, reason } when the runs dir cannot be used (an unusable dir is never read, not read as empty).
function listRuns({ dir: explicitDir, env = process.env } = {}) {
  const ens = explicitDir ? { ok: true, path: explicitDir, reason: null } : runtimePaths.ensureRunsDir(env);
  if (!ens.ok) return { dir: null, reason: ens.reason };
  const dir = ens.path;
  let entries = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.manifest.json'));
  } catch (_e) { /* absent dir → empty list */ }
  const out = [];
  for (const f of entries) {
    try {
      const m = readManifest(path.join(dir, f));
      // Panel manifests share the dir; tell them apart by type, not by file-name prefix.
      if (m && m.artifact_type === 'plan_review_panel_manifest') continue;
      out.push({
        run_id: m.run_id || null,
        role: m.role || null,
        runner: m.runner || null,
        model: m.model || null,
        started_at: m.started_at || null,
        ended_at: m.ended_at || null,
        parent_run_id: m.parent_run_id || null,
        root_run_id: m.root_run_id || null,
        session_id: typeof m.session_id === 'string' && m.session_id ? m.session_id : null,
        depth: typeof m.depth === 'number' ? m.depth : (m.depth != null ? Number(m.depth) : null),
        manifest: path.join(dir, f),
      });
    } catch (_e) { /* unreadable manifest skipped */ }
  }
  out.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));
  return { dir, rows: out };
}

// One run's status object, or { error, reason } when its manifest cannot be read. Same shape the CLI emits.
function runStatus(runId, { dir: explicitDir, env = process.env, stallSecs = DEFAULT_STALL_SECS, format = null } = {}) {
  const ens = explicitDir ? { ok: true, path: explicitDir, reason: null } : runtimePaths.ensureRunsDir(env);
  if (!ens.ok) return { error: 'runs directory unusable', reason: ens.reason, run_id: runId };
  const manifestPath = path.join(ens.path, `${sanitizeRunId(runId)}.manifest.json`);
  let manifest;
  try {
    manifest = readManifest(manifestPath);
  } catch (_e) {
    return { error: 'manifest not found or unreadable', run_id: runId, manifest: manifestPath };
  }
  return { status: buildStatus(manifest, manifestPath, null, stallSecs, format) };
}

function manifestDir(explicit) {
  if (explicit) return explicit;
  return runtimePaths.runsDir(process.env);
}

// manifestDir plus the BL-0336 ensure: a runs dir that does not exist yet is made (an empty one means "no
// dispatches"); one that cannot be used says why instead of reading as empty. An explicit --dir is the caller's.
function ensuredManifestDir(explicit) {
  if (explicit) return { dir: explicit, error: null };
  const r = runtimePaths.ensureRunsDir(process.env);
  return { dir: r.path, error: r.ok ? null : r.reason };
}
function unusableRunsDir(reason) {
  process.stderr.write(`dispatch-status: runs directory unusable: ${reason}\n`);
  return 4;
}

function sanitizeRunId(id) {
  return String(id).replace(/[^A-Za-z0-9._-]/g, '-');
}

function readManifest(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('manifest is not a JSON object');
  }
  return parsed;
}

// --- log parsing (format auto-detect; telemetry-null when signal absent) -------

function detectFormat(text) {
  const head = text.slice(0, 4096).split(/\r?\n/);
  for (const line of head) {
    const t = line.trim();
    if (!t) continue;
    if (/^OpenAI Codex v\d/.test(t)) return 'codex-chrome';
  }
  let jsonLines = 0;
  for (const line of head.slice(0, 20)) {
    const t = line.trim();
    if (!t.startsWith('{') || !t.endsWith('}')) continue;
    try { JSON.parse(t); jsonLines += 1; } catch (_e) { /* not JSON */ }
  }
  if (jsonLines >= 1) return 'jsonl';
  // codex header may be preceded by merged stdout noise; scan whole text once
  if (/^OpenAI Codex v\d/m.test(text)) return 'codex-chrome';
  return 'plain';
}

function emptyTokens() {
  return { total_tokens: null, input_tokens: null, output_tokens: null, cache_read_tokens: null };
}

function parseCodexChrome(text) {
  // Empirical format (codex v0.143/0.144, hooks/tests/fixtures/dispatch-status/):
  // section headers on their own line: user / exec / codex / thinking; the run
  // ends with a standalone "tokens used" line followed by a comma-grouped number.
  //
  // Injection posture (gpt-5.5 R3): worker command output is embedded UNESCAPED in
  // this text stream, so any pattern a worker can type is spoofable mid-stream.
  // tokens are therefore TAIL-ANCHORED only — the genuine footer is written by the
  // harness as the very last thing, so anything non-blank after a candidate footer
  // disqualifies it. This nulls tokens for mid-run reads (footer not written yet —
  // honest) and defeats mid-stream fakes. Residual: an ABORTED run whose final
  // output happens to be a crafted fake footer; dispatch-hetero's emit() closes
  // that by extracting usage only on a clean worker exit (genuine footer then
  // always owns the tail). events/tool_calls/last_action remain best-effort
  // HEURISTIC counters in this text format (a worker can echo section-header-like
  // lines) — scheduling color only, never precision inputs.
  const lines = text.split(/\r?\n/);
  let events = 0;
  let toolCalls = 0;
  let lastAction = null;
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (t === 'user' || t === 'exec' || t === 'codex' || t === 'thinking') {
      events += 1;
      lastAction = t;
      if (t === 'exec') toolCalls += 1;
    }
  }
  let total = null;
  let i = lines.length - 1;
  while (i >= 0 && lines[i].trim() === '') i -= 1;
  if (i >= 1 && /^[\d,]+$/.test(lines[i].trim()) && lines[i - 1].trim() === 'tokens used') {
    const v = Number(lines[i].trim().replace(/,/g, ''));
    if (Number.isFinite(v)) total = v;
  }
  const tokens = emptyTokens();
  tokens.total_tokens = total;
  const hasTokens = total !== null;
  return { events: events || null, tool_calls: toolCalls, last_action: lastAction, tokens: hasTokens ? tokens : null, usage_source: hasTokens ? 'codex-chrome' : 'none' };
}

function numOrNull(v) {
  return Number.isFinite(v) && v >= 0 ? v : null;
}

function scanTokenKeys(obj, acc) {
  // Generic key scan (NOT a vendor schema claim): accepts the common Anthropic/
  // OpenAI-style usage key spellings wherever they appear in the object tree.
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') { scanTokenKeys(v, acc); continue; }
    if (typeof v !== 'number') continue;
    if (k === 'input_tokens' || k === 'prompt_tokens' || k === 'inputTokens') acc.input = v;
    else if (k === 'output_tokens' || k === 'completion_tokens' || k === 'outputTokens') acc.output = v;
    else if (k === 'cache_read_input_tokens' || k === 'cached_tokens' || k === 'cacheReadInputTokens' || k === 'cacheReadTokens') acc.cache = v;
    else if (k === 'total_tokens' || k === 'totalTokens') acc.total = v;
  }
}

function parseJsonl(text) {
  const lines = text.split(/\r?\n/);
  let events = 0;
  let toolCalls = 0;
  let lastAction = null;
  const acc = { input: NaN, output: NaN, cache: NaN, total: NaN };
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('{') || !t.endsWith('}')) continue;
    let obj;
    try { obj = JSON.parse(t); } catch (_e) { continue; }
    if (!obj || typeof obj !== 'object') continue;
    events += 1;
    const type = typeof obj.type === 'string' ? obj.type : (typeof obj.event === 'string' ? obj.event : null);
    if (type) lastAction = type;
    if ((type && /tool/i.test(type)) || obj.tool_name || obj.toolName) toolCalls += 1;
    scanTokenKeys(obj, acc); // last-seen wins: cumulative usage events overwrite older ones
  }
  const tokens = emptyTokens();
  tokens.input_tokens = numOrNull(acc.input);
  tokens.output_tokens = numOrNull(acc.output);
  tokens.cache_read_tokens = numOrNull(acc.cache);
  tokens.total_tokens = numOrNull(acc.total);
  if (tokens.total_tokens === null && tokens.input_tokens !== null && tokens.output_tokens !== null) {
    tokens.total_tokens = tokens.input_tokens + tokens.output_tokens;
  }
  const hasTokens = Object.values(tokens).some((v) => v !== null);
  return { events: events || null, tool_calls: toolCalls || (events ? 0 : null), last_action: lastAction, tokens: hasTokens ? tokens : null, usage_source: hasTokens ? 'jsonl' : 'none' };
}

function parseJsonlOpencode(text) {
  // OpenCode `--format json` event stream: per-step usage lives on
  // {"type":"step_finish","part":{"tokens":{total,input,output,reasoning,cache:{read,write}}}}.
  // Sum across every step_finish; other event types are ignored for tokens.
  const lines = text.split(/\r?\n/);
  let events = 0;
  let toolCalls = 0;
  let lastAction = null;
  let total = 0;
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let hadTokens = false;
  const seen = {}; // a key never reported by any step stays null (unknown is null, never 0)
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('{') || !t.endsWith('}')) continue;
    let obj;
    try { obj = JSON.parse(t); } catch (_e) { continue; }
    if (!obj || typeof obj !== 'object') continue;
    events += 1;
    const type = typeof obj.type === 'string' ? obj.type : (typeof obj.event === 'string' ? obj.event : null);
    if (type) lastAction = type;
    if ((type && /tool/i.test(type)) || obj.tool_name || obj.toolName) toolCalls += 1;
    if (type !== 'step_finish') continue;
    const part = obj.part && typeof obj.part === 'object' ? obj.part : null;
    const tok = part && part.tokens && typeof part.tokens === 'object' ? part.tokens : null;
    if (!tok) continue;
    const cache = tok.cache && typeof tok.cache === 'object' ? tok.cache : {};
    const add = (key, v) => { if (Number.isFinite(v) && v >= 0) { seen[key] = true; return v; } return 0; };
    total += add('total', tok.total);
    input += add('input', tok.input);
    output += add('output', tok.output);
    reasoning += add('reasoning', tok.reasoning);
    cacheRead += add('cacheRead', cache.read);
    cacheWrite += add('cacheWrite', cache.write);
    hadTokens = true;
  }
  const tokens = emptyTokens();
  if (hadTokens) {
    tokens.total_tokens = seen.total ? total : null;
    tokens.input_tokens = seen.input ? input : null;
    tokens.output_tokens = seen.output ? output : null;
    tokens.cache_read_tokens = seen.cacheRead ? cacheRead : null;
    tokens.reasoning_tokens = seen.reasoning ? reasoning : null;
    tokens.cache_write_tokens = seen.cacheWrite ? cacheWrite : null;
  }
  return {
    events: events || null,
    tool_calls: toolCalls || (events ? 0 : null),
    last_action: lastAction,
    tokens: hadTokens ? tokens : null,
    usage_source: hadTokens ? 'jsonl-opencode' : 'none',
  };
}

function parsePiRpc(text) {
  // pi-rpc parser is separate because `message.usage` includes a nested `cost`
  // object. The generic recursive JSONL scan would recurse into cost and can
  // incorrectly treat its zeroes as real per-message usage.
  const lines = text.split(/\r?\n/);
  let events = 0;
  let toolCalls = 0;
  let lastAction = null;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let hadUsage = false;
  let seenIn = false; let seenOut = false; let seenCache = false;
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('{') || !t.endsWith('}')) continue;
    let obj;
    try { obj = JSON.parse(t); } catch (_e) { continue; }
    if (!obj || typeof obj !== 'object') continue;
    events += 1;
    const type = typeof obj.type === 'string' ? obj.type : (typeof obj.event === 'string' ? obj.event : null);
    if (type) lastAction = type;
    if (type === 'tool_execution_start') toolCalls += 1;
    const usage = obj?.message?.usage;
    if (usage && typeof usage === 'object') {
      const iu = Number(usage.input);
      const ou = Number(usage.output);
      const cr = Number(usage.cacheRead);
      if (usage.input != null && Number.isFinite(iu)) { input += iu; seenIn = true; }
      if (usage.output != null && Number.isFinite(ou)) { output += ou; seenOut = true; }
      if (usage.cacheRead != null && Number.isFinite(cr)) { cacheRead += cr; seenCache = true; }
      hadUsage = true;
    }
  }
  const tokens = emptyTokens();
  if (hadUsage) {
    tokens.input_tokens = seenIn ? input : null;
    tokens.output_tokens = seenOut ? output : null;
    tokens.cache_read_tokens = seenCache ? cacheRead : null;
    tokens.total_tokens = seenIn && seenOut ? input + output : null;
  }
  return {
    events: events || null,
    tool_calls: toolCalls,
    last_action: lastAction,
    tokens: hadUsage ? tokens : null,
    usage_source: hadUsage ? 'pi-rpc' : 'none',
  };
}

function assertNoDuplicateJsonKeys(text) {
  let index = 0;
  const fail = (message) => { throw new Error(message); };
  const whitespace = () => {
    while (index < text.length && /[\u0009\u000a\u000d\u0020]/.test(text[index])) index += 1;
  };
  const stringToken = () => {
    if (text[index] !== '"') fail('expected JSON string');
    const start = index;
    index += 1;
    while (index < text.length) {
      const ch = text[index++];
      if (ch === '"') {
        const raw = text.slice(start, index);
        try { return JSON.parse(raw); } catch (_error) { fail('invalid JSON string'); }
      }
      if (ch === '\\') {
        if (index >= text.length) fail('truncated JSON escape');
        const escaped = text[index++];
        if (escaped === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(index, index + 4))) fail('invalid Unicode escape');
          index += 4;
        } else if (!'"\\/bfnrt'.includes(escaped)) {
          fail('invalid JSON escape');
        }
      } else if (ch.charCodeAt(0) < 0x20) {
        fail('unescaped JSON control character');
      }
    }
    fail('unterminated JSON string');
  };
  const value = () => {
    whitespace();
    if (text[index] === '{') {
      index += 1;
      whitespace();
      const keys = new Set();
      if (text[index] === '}') { index += 1; return; }
      while (index < text.length) {
        const key = stringToken();
        if (keys.has(key)) fail(`duplicate JSON key: ${key}`);
        keys.add(key);
        whitespace();
        if (text[index++] !== ':') fail('expected JSON colon');
        value();
        whitespace();
        if (text[index] === '}') { index += 1; return; }
        if (text[index++] !== ',') fail('expected JSON object delimiter');
        whitespace();
      }
      fail('unterminated JSON object');
    }
    if (text[index] === '[') {
      index += 1;
      whitespace();
      if (text[index] === ']') { index += 1; return; }
      while (index < text.length) {
        value();
        whitespace();
        if (text[index] === ']') { index += 1; return; }
        if (text[index++] !== ',') fail('expected JSON array delimiter');
      }
      fail('unterminated JSON array');
    }
    if (text[index] === '"') { stringToken(); return; }
    const tail = text.slice(index);
    const literal = /^(?:true|false|null)/.exec(tail);
    if (literal) { index += literal[0].length; return; }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(tail);
    if (number) { index += number[0].length; return; }
    fail('invalid JSON value');
  };
  value();
  whitespace();
  if (index !== text.length) fail('trailing bytes after JSON envelope');
}

function exactObjectKeys(value, expected, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`${label} fields must be exactly ${wanted.join(',')}`);
  }
}

function safeNonnegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a nonnegative safe integer`);
  }
}

function parseAgyEnvelopeText(text) {
  assertNoDuplicateJsonKeys(text);
  let envelope;
  try { envelope = JSON.parse(text); } catch (error) {
    throw new Error(`invalid JSON: ${error.message}`);
  }
  exactObjectKeys(
    envelope,
    ['conversation_id', 'duration_seconds', 'num_turns', 'response', 'status', 'usage'],
    'agy envelope',
  );
  if (typeof envelope.conversation_id !== 'string' || envelope.conversation_id.length === 0) {
    throw new Error('agy envelope conversation_id must be a non-empty string');
  }
  if (typeof envelope.duration_seconds !== 'number'
      || !Number.isFinite(envelope.duration_seconds) || envelope.duration_seconds < 0) {
    throw new Error('agy envelope duration_seconds must be a nonnegative finite number');
  }
  safeNonnegativeInteger(envelope.num_turns, 'agy envelope num_turns');
  if (typeof envelope.response !== 'string') throw new Error('agy envelope response must be a string');
  if (envelope.status !== 'SUCCESS') throw new Error('agy envelope status must equal SUCCESS');
  exactObjectKeys(
    envelope.usage,
    ['cache_read_tokens', 'input_tokens', 'output_tokens', 'thinking_tokens', 'total_tokens'],
    'agy envelope usage',
  );
  for (const key of ['cache_read_tokens', 'input_tokens', 'output_tokens', 'thinking_tokens', 'total_tokens']) {
    safeNonnegativeInteger(envelope.usage[key], `agy envelope usage.${key}`);
  }
  return {
    response: envelope.response,
    usage: {
      total_tokens: envelope.usage.total_tokens,
      input_tokens: envelope.usage.input_tokens,
      output_tokens: envelope.usage.output_tokens,
      cache_read_tokens: envelope.usage.cache_read_tokens,
      source: 'agy-json',
    },
  };
}

function parseAgyEnvelopeFile(logPath) {
  return parseAgyEnvelopeText(fs.readFileSync(logPath, 'utf8'));
}

function parseLog(logPath, declaredFormat) {
  // declaredFormat is the DISPATCHER's declaration of what stream format it invoked
  // (manifest log_format / --format): the dispatcher knows its own runner flags, so
  // this is a harness-authoritative channel. Content sniffing ('auto') exists ONLY
  // for ad-hoc diagnostics on a bare --log — it must never be the embedded path,
  // because a worker's own output can contain JSON lines (or fake chrome) and
  // sniffing would promote that self-report into telemetry (gpt-5.5 R2 finding).
  const base = { events: null, tool_calls: null, last_action: null, tokens: null, usage_source: 'none', log_bytes: null, format: 'missing' };
  let text;
  try {
    text = fs.readFileSync(logPath, 'utf8');
  } catch (_e) {
    return base;
  }
  base.log_bytes = Buffer.byteLength(text);
  const format = declaredFormat && declaredFormat !== 'auto' ? declaredFormat : detectFormat(text);
  base.format = format;
  if (format === 'codex-chrome') return { ...base, ...parseCodexChrome(text) };
  if (format === 'jsonl') return { ...base, ...parseJsonl(text) };
  if (format === 'jsonl-opencode') return { ...base, ...parseJsonlOpencode(text) };
  if (format === 'pi-rpc') return { ...base, ...parsePiRpc(text) };
  if (format === 'agy-json') {
    const derived = parseAgyEnvelopeText(text);
    const { source, ...tokens } = derived.usage;
    return { ...base, tokens, usage_source: source };
  }
  return base; // plain: honest nulls (legacy/ad-hoc text and cc-shim carry no usage)
}

// --- liveness probes ------------------------------------------------------------

function probeLock(lockPath) {
  if (!lockPath) return 'n/a';
  if (!fs.existsSync(lockPath)) return 'n/a';
  // flock(1) -n: acquires+releases if free (rc 0 → NOT live), rc 1 → held (live).
  // Same probe contract as lib/worktree-reap.sh _wt_is_live.
  const r = spawnSync('flock', ['-n', lockPath, 'true'], { stdio: 'ignore', timeout: 5000 });
  if (r.error || typeof r.status !== 'number') return 'unsupported';
  if (r.status === 0) return 'free';
  return 'held';
}

function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'n/a';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    if (err && err.code === 'EPERM') return 'alive';
    return 'dead';
  }
}

function probeScope(unit) {
  if (!unit) return 'n/a';
  const r = spawnSync('systemctl', ['--user', 'is-active', unit], { stdio: 'ignore', timeout: 5000 });
  if (r.error || typeof r.status !== 'number') return 'n/a';
  return r.status === 0 ? 'active' : 'inactive';
}

// flock is PRIMARY and authoritative in BOTH directions (the _wt_is_live contract):
// the worker inherits the lock fd, so "free" means dispatcher AND worker are gone —
// a still-"alive" pid at that point is pid reuse, never the run. scope/pid are
// consulted only when no lock verdict exists (review manifests have no lock).
// alive: true (definitively live) | false (definitively dead) | null (no signal).
function probeAlive(manifest) {
  const liveness = {
    lock: probeLock(manifest ? manifest.lock_path : null),
    pid: probePid(manifest ? manifest.pid : null),
    scope: probeScope(manifest ? manifest.scope_unit : null),
  };
  let alive;
  if (liveness.lock === 'held') {
    alive = true;
  } else if (liveness.lock === 'free') {
    alive = false;
  } else if (liveness.scope === 'active' || liveness.pid === 'alive') {
    alive = true;
  } else if (liveness.pid === 'n/a' && liveness.scope === 'n/a') {
    alive = null;
  } else {
    alive = false;
  }
  return { liveness, alive };
}

function filesTouched(worktree, baseSha) {
  // Git-artifact-derived (never log/self-report). Null when the worktree is gone
  // (post-success reap) or git fails — an honest "can't tell", not an empty list.
  if (!worktree || !fs.existsSync(worktree)) return null;
  const files = new Set();
  const status = spawnSync('git', ['-C', worktree, 'status', '--porcelain'], { encoding: 'utf8', timeout: 10000 });
  if (status.error || status.status !== 0) return null;
  for (const line of status.stdout.split('\n')) {
    if (line.length > 3) files.add(line.slice(3).trim());
  }
  if (baseSha) {
    const diff = spawnSync('git', ['-C', worktree, 'diff', '--name-only', `${baseSha}..HEAD`], { encoding: 'utf8', timeout: 10000 });
    if (!diff.error && diff.status === 0) {
      for (const line of diff.stdout.split('\n')) {
        const t = line.trim();
        if (t) files.add(t);
      }
    }
  }
  return Array.from(files).slice(0, FILES_TOUCHED_CAP);
}

// --- outcome mismatch (status vs commit; report-only) ----------------------------

function shaOrNull(v) {
  return typeof v === 'string' && COMMIT_SHA_RE.test(v) ? v : null;
}

function readResultCommit(manifest) {
  if (!manifest) return null;
  const fromManifest = shaOrNull(manifest.commit);
  if (fromManifest) return fromManifest;
  const ledger = typeof manifest.ledger === 'string' && manifest.ledger ? manifest.ledger : null;
  const stage = typeof manifest.stage === 'string' && manifest.stage ? manifest.stage : null;
  const runId = typeof manifest.run_id === 'string' && manifest.run_id ? manifest.run_id : null;
  if (!ledger || !stage || !runId) return null;
  const resultPath = path.join(`${ledger}.results`, `${runId}.${stage}.result.json`);
  try {
    const doc = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    return doc && typeof doc === 'object' ? shaOrNull(doc.commit) : null;
  } catch (_e) {
    return null;
  }
}

function commitResolves(manifest, sha) {
  if (!manifest || !sha) return false;
  const attempts = [];
  if (typeof manifest.worktree === 'string' && manifest.worktree && fs.existsSync(manifest.worktree)) {
    attempts.push(['-C', manifest.worktree, 'cat-file', '-e', `${sha}^{commit}`]);
  }
  if (typeof manifest.repo_root === 'string' && manifest.repo_root && fs.existsSync(manifest.repo_root)) {
    attempts.push(['-C', manifest.repo_root, 'cat-file', '-e', `${sha}^{commit}`]);
  }
  if (typeof manifest.repo === 'string' && path.isAbsolute(manifest.repo) && fs.existsSync(manifest.repo)) {
    attempts.push(['-C', manifest.repo, 'cat-file', '-e', `${sha}^{commit}`]);
  }
  if (typeof manifest.repo_identity === 'string' && manifest.repo_identity.startsWith('git-common-dir:')) {
    const gitDir = manifest.repo_identity.slice('git-common-dir:'.length);
    if (gitDir) attempts.push(['--git-dir', gitDir, 'cat-file', '-e', `${sha}^{commit}`]);
  }
  for (const args of attempts) {
    const r = spawnSync('git', args, { stdio: 'ignore', timeout: 5000, env: cleanGitEnv() });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

function runHasEnded(manifest) {
  if (!manifest) return false;
  if (manifest.ended_at) return true;
  return typeof manifest.final_status === 'string' && manifest.final_status.length > 0;
}

// ended_no_commit | commit_marked_failed | commit_unverified | null
function outcomeMismatch(manifest) {
  if (!manifest) return null;
  const status = typeof manifest.final_status === 'string' ? manifest.final_status : '';
  const sha = readResultCommit(manifest);
  if (runHasEnded(manifest) && !sha && SUCCESS_FINAL_STATUSES.has(status)) return 'ended_no_commit';
  if (sha && FAILURE_FINAL_STATUSES.has(status)) {
    return commitResolves(manifest, sha) ? 'commit_marked_failed' : 'commit_unverified';
  }
  return null;
}

function listMismatches({ dir: explicitDir, env = process.env } = {}) {
  const listed = listRuns({ dir: explicitDir, env });
  if (!listed.dir) return listed;
  const rows = [];
  for (const row of listed.rows) {
    let manifest;
    try {
      manifest = readManifest(row.manifest);
    } catch (_e) { continue; }
    const mismatch = outcomeMismatch(manifest);
    if (!mismatch) continue;
    rows.push({ ...row, outcome_mismatch: mismatch });
  }
  return { dir: listed.dir, rows };
}

// --- modes -----------------------------------------------------------------------

function buildStatus(manifest, manifestPath, logOverride, stallSecs, formatOverride) {
  const logPath = logOverride || (manifest ? manifest.log_path : null);
  const declared = formatOverride || (manifest && manifest.log_format) || 'auto';
  const parsed = logPath ? parseLog(logPath, declared) : parseLog('', declared);
  let logStat = null;
  if (logPath && fs.existsSync(logPath)) {
    const st = fs.statSync(logPath);
    logStat = { path: logPath, exists: true, bytes: st.size, mtime_age_s: Math.max(0, Math.round((Date.now() - st.mtimeMs) / 1000)) };
  } else {
    logStat = { path: logPath, exists: false, bytes: null, mtime_age_s: null };
  }

  const { liveness, alive: probedAlive } = probeAlive(manifest);
  let alive = probedAlive;
  let phase = alive === true ? 'running' : (alive === false ? 'exited' : 'unknown');
  if (manifest && manifest.ended_at) { alive = false; phase = 'exited'; }

  const lastEventAge = logStat.mtime_age_s;
  const stallLimit = stallLimitSecs(manifest, stallSecs);
  const stall = alive === true && lastEventAge !== null ? lastEventAge > stallLimit : (alive === true ? null : false);
  const status = {
    schema: 1,
    run_id: manifest ? manifest.run_id || null : null,
    role: manifest ? manifest.role || null : null,
    runner: manifest ? manifest.runner || null : null,
    model: manifest ? manifest.model || null : null,
    phase,
    alive,
    liveness,
    log: logStat,
    last_event_age_s: lastEventAge,
    events: parsed.events,
    tool_calls: parsed.tool_calls,
    last_action: parsed.last_action,
    files_touched: filesTouched(manifest ? manifest.worktree : null, manifest ? manifest.base_sha : null),
    tokens: parsed.tokens,
    usage_source: parsed.usage_source,
    final_status: manifest ? manifest.final_status || null : null,
    tip_verify: manifest && TIP_VERIFY_VALUES.has(manifest.tip_verify) ? manifest.tip_verify : null,
    // tested | syntax_only | not_verified, with the sentence a person reads; null on older manifests.
    verify_verdict: manifest && manifest.verify_verdict && typeof manifest.verify_verdict.text === 'string'
      ? manifest.verify_verdict : null,
    tip_verify_source: manifest && TIP_VERIFY_OBJECT.has(manifest.tip_verify) && TIP_VERIFY_SOURCES.has(manifest.tip_verify_source)
      ? manifest.tip_verify_source : null,
    stall,
    stall_limit_s: stallLimit,
    // result written = the dispatcher finalized the manifest (final_status / ended_at); never worker self-report.
    result_written: !!(manifest && (manifest.final_status || manifest.ended_at)),
    outcome_mismatch: outcomeMismatch(manifest),
    manifest: manifestPath || null,
  };
  if (manifest && Object.prototype.hasOwnProperty.call(manifest, 'unit_id')) {
    status.unit_id = manifest.unit_id;
  }
  if (manifest && Object.prototype.hasOwnProperty.call(manifest, 'contract_sha256')) {
    status.contract_sha256 = manifest.contract_sha256;
  }
  if (manifest && Object.prototype.hasOwnProperty.call(manifest, 'go')) {
    status.go = manifest.go;
  }
  return status;
}

function usageOnly(logPath, declaredFormat) {
  // Output discipline: EXACTLY one line — a usage object or the literal `null`.
  // Embedded in dispatch-hetero emit(); must never emit anything else or fail.
  try {
    const parsed = parseLog(logPath, declaredFormat);
    if (!parsed.tokens) { process.stdout.write('null\n'); return; }
    process.stdout.write(`${JSON.stringify({ ...parsed.tokens, source: parsed.usage_source })}\n`);
  } catch (_e) {
    process.stdout.write('null\n');
  }
}

// --- reap (manifest + dead-worktree retention) ------------------------------------
// BACKLOG 2026-07-13 (b): manifests (and failure-kept worktrees) accumulated with no
// retention — 602 manifests + multi-hundred-MB dead worktrees helped exhaust the /tmp
// per-user quota. Policy (conservative, artifact-not-self-report):
//   - a LIVE run (probeAlive true) is NEVER touched, regardless of age;
//   - manifest reaped only when not-live AND older than --days (ended_epoch ||
//     started_epoch || file mtime); unparseable manifests are reported in errors[],
//     never deleted;
//   - a failure-kept worktree (alive === false, absolute path, exists) is judged by
//     scripts/lib/safe-delete.js: merged to remote origin develop/main (ancestor only),
//     clean, and unused. Not-deletable worktrees are listed in kept_worktrees with
//     reasons[]; worktrees with git metadata keep their manifest for a later retry.
//     Deletion calls safe-delete deleteWorktree (re-judged, `git worktree remove`
//     without --force).

function worktreeOwnerRepo(wt) {
  // A linked worktree's .git is a FILE: "gitdir: <abs>/.git/worktrees/<name>".
  try {
    const gitFile = path.join(wt, '.git');
    if (!fs.statSync(gitFile).isFile()) return null;
    const m = fs.readFileSync(gitFile, 'utf8').match(/^gitdir:\s*(.+)$/m);
    if (!m) return null;
    const gd = m[1].trim();
    const idx = gd.indexOf(`${path.sep}.git${path.sep}worktrees${path.sep}`);
    return idx === -1 ? null : gd.slice(0, idx);
  } catch (_e) {
    return null;
  }
}

function reapRuns(dir, days, dryRun, opts = {}) {
  const out = {
    schema: 1,
    dry_run: !!dryRun,
    dir,
    days,
    scanned: 0,
    reaped_manifests: [],
    reaped_worktrees: [],
    kept_worktrees: [],
    blocked_only_by_unreadable: 0,
    skipped_live: 0,
    skipped_fresh: 0,
    errors: [],
  };
  let entries = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.manifest.json'));
  } catch (_e) { /* absent dir → empty result */ }
  const nowS = Math.floor(Date.now() / 1000);
  const maxAgeS = days * 86400;
  const ctx = safeDelete.createContext(opts.testProcRoot ? { procRoot: opts.testProcRoot } : {});
  for (const f of entries) {
    const file = path.join(dir, f);
    out.scanned += 1;
    let m;
    try {
      m = readManifest(file);
    } catch (e) {
      out.errors.push({ file, error: `unparseable: ${e.message}` });
      continue;
    }
    const ended = Boolean(m.ended_at || m.final_status);
    const alive = ended ? false : probeAlive(m).alive;
    if (alive === true) { out.skipped_live += 1; continue; }
    let refEpoch;
    if (Number.isFinite(m.ended_epoch)) refEpoch = m.ended_epoch;
    else if (Number.isFinite(m.started_epoch)) refEpoch = m.started_epoch;
    else {
      try { refEpoch = Math.floor(fs.statSync(file).mtimeMs / 1000); } catch (_e) { refEpoch = nowS; }
    }
    if (nowS - refEpoch <= maxAgeS) { out.skipped_fresh += 1; continue; }

    const wt = typeof m.worktree === 'string' && m.worktree ? m.worktree : null;
    let wtRemovalFailed = false;
    if (wt && alive === false && path.isAbsolute(wt) && fs.existsSync(wt)) {
      const marker = path.join(wt, '.autopilot-worktree');
      const wtLock = path.join(wt, '.autopilot-worktree.lock');
      const lockProbe = probeLock(wtLock);
      const logLock = lockProbe === 'free' ? 'free' : lockProbe === 'held' ? 'held_by_us' : 'unavailable';
      const wtBranch = typeof m.branch === 'string' && m.branch ? m.branch : null;
      const eligible = fs.existsSync(marker) && lockProbe === 'free';
      if (!eligible) {
        // Preserve the baseline manifest eligibility: unmarked or non-free-lock
        // directories are not deletion attempts and their aged manifests retire.
      } else {
        const repoRoot = worktreeOwnerRepo(wt) || undefined;
        const judgment = safeDelete.judgeWorktree({ path: wt, repo: repoRoot, ctx });
        const logBranch = judgment.branch || wtBranch;
        if (!judgment.deletable) {
          const reasons = judgment.reasons.slice();
          out.kept_worktrees.push({
            path: wt,
            why: reasons.join(','),
            reasons,
            unmerged: judgment.unmerged,
          });
          wtRemovalFailed = true;
          if (!dryRun) {
            const usage = safeDelete.processUsesDir(wt, safeDelete.ensureProcSnapshot(ctx), ctx);
            logWorktreeRemoval({
              remover: 'dispatch-status.js',
              path: wt,
              branch: logBranch,
              reason: reasons.join(',') || 'safe_delete_blocked',
              lock: logLock,
              live_pids: usage.pids || [],
              outcome: 'skipped',
            });
          }
        } else if (dryRun) {
          out.reaped_worktrees.push(wt);
        } else {
          const deleted = safeDelete.deleteWorktree({ path: wt, repo: repoRoot, ctx });
          // partial_removal first: git already started deleting and the
          // directory remains — record it as a failure with the path and
          // the underlying error, never as a plain skip of an untouched
          // directory.
          const partial = Array.isArray(deleted.reasons) && deleted.reasons.includes('partial_removal');
          if (partial) {
            wtRemovalFailed = true;
            const detail = `worktree: partial_removal${deleted.partialPath ? ` (${deleted.partialPath})` : ''}: ${deleted.error || 'partial_removal'}`;
            out.errors.push({ file, error: detail });
            logWorktreeRemoval({
              remover: 'dispatch-status.js',
              path: wt,
              branch: deleted.branch || logBranch,
              reason: detail,
              lock: logLock,
              live_pids: [],
              outcome: 'failed',
            });
          } else if (!deleted.deletable) {
            const reasons = deleted.reasons.slice();
            out.kept_worktrees.push({
              path: wt,
              why: reasons.join(','),
              reasons,
              unmerged: deleted.unmerged,
            });
            wtRemovalFailed = true;
            logWorktreeRemoval({
              remover: 'dispatch-status.js',
              path: wt,
              branch: deleted.branch || logBranch,
              reason: reasons.join(',') || 'safe_delete_blocked',
              lock: logLock,
              live_pids: [],
              outcome: 'skipped',
            });
          } else if (!deleted.removed) {
            wtRemovalFailed = true;
            out.errors.push({ file, error: `worktree: ${deleted.error || 'remove_failed'}` });
            logWorktreeRemoval({
              remover: 'dispatch-status.js',
              path: wt,
              branch: deleted.branch || logBranch,
              reason: `worktree: ${deleted.error || 'remove_failed'}`,
              lock: logLock,
              live_pids: [],
              outcome: 'failed',
            });
          } else {
            out.reaped_worktrees.push(wt);
            logWorktreeRemoval({
              remover: 'dispatch-status.js',
              path: wt,
              branch: deleted.branch || logBranch,
              reason: 'safe_delete_merged_clean_unused',
              lock: logLock,
              live_pids: [],
              outcome: 'removed',
            });
          }
        }
      }
    }
    if (wtRemovalFailed) continue;

    if (dryRun) {
      out.reaped_manifests.push(f);
    } else {
      try {
        fs.unlinkSync(file);
        out.reaped_manifests.push(f);
      } catch (e) {
        out.errors.push({ file, error: `manifest: ${e.message}` });
      }
    }
  }
  out.blocked_only_by_unreadable = out.kept_worktrees.filter((x) => Array.isArray(x.reasons)
    && x.reasons.length > 0
    && x.reasons.every((r) => r === 'use_unknown')).length;
  return out;
}

// BL-0435: fell_back is a dispatch that already retreated. It is not an ordinary dispatch.
function reconcileManifests(dir) {
  const out = { ordinary: 0, fell_back: 0, unreadable: 0 };
  let entries = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.manifest.json'));
  } catch (_e) {
    return out;
  }
  for (const f of entries) {
    let m;
    try {
      m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch (_e) {
      out.unreadable += 1;
      continue;
    }
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      out.unreadable += 1;
      continue;
    }
    if (m.artifact_type === 'plan_review_panel_manifest') continue;
    if (m.fell_back && typeof m.fell_back === 'object' && !Array.isArray(m.fell_back)) {
      out.fell_back += 1;
    } else {
      out.ordinary += 1;
    }
  }
  return out;
}

function main(argv) {
  const args = { stallSecs: DEFAULT_STALL_SECS, days: 7 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--run') { args.run = argv[++i]; }
    else if (a === '--alive') { (args.alive = args.alive || []).push(argv[++i]); }
    else if (a === '--dir') { args.dir = argv[++i]; }
    else if (a === '--log') { args.log = argv[++i]; }
    else if (a === '--manifest') { args.manifest = argv[++i]; }
    else if (a === '--runner') { args.runner = argv[++i]; } // labeling hint only
    else if (a === '--format') { args.format = argv[++i]; } // dispatcher-declared stream format
    else if (a === '--stall-secs') { args.stallSecs = Number(argv[++i]); }
    else if (a === '--summary') { args.summary = true; }
    else if (a === '--usage-only') { args.usageOnly = true; }
    else if (a === '--agy-envelope') { args.agyEnvelope = true; }
    else if (a === '--list') { args.list = true; }
    else if (a === '--mismatches') { args.mismatches = true; }
    else if (a === '--json') { args.json = true; }
    else if (a === '--reconcile') { args.reconcile = true; }
    else if (a === '--panels') { args.panels = true; }
    else if (a === '--panel') {
      args.panel = argv[++i];
      if (!args.panel || args.panel.startsWith('--')) {
        process.stderr.write('--panel requires a value: a manifest file path or a panel-<key> prefix (list them with --panels)\n');
        return 2;
      }
    }
    else if (a === '--limit') { args.limit = argv[++i]; }
    else if (a === '--reap') { args.reap = true; }
    else if (a === '--days') { args.days = Number(argv[++i]); }
    else if (a === '--dry-run') { args.dryRun = true; }
    else if (a === '--test-proc-root') { args.testProcRoot = argv[++i]; }
    else if (a === '--help' || a === '-h') { args.help = true; }
    else { process.stderr.write(`unknown argument: ${a}\n`); return 2; }
  }
  if (args.help) {
    const src = fs.readFileSync(__filename, 'utf8');
    for (const line of src.split('\n')) {
      if (line.startsWith('//')) process.stdout.write(`${line.replace(/^\/\/ ?/, '')}\n`);
      else if (!line.startsWith('#!') && !line.startsWith("'use strict'")) break;
    }
    return 0;
  }
  if (!Number.isFinite(args.stallSecs) || args.stallSecs <= 0) {
    process.stderr.write('--stall-secs must be a positive number\n');
    return 2;
  }
  if (args.format && !['codex-chrome', 'jsonl', 'jsonl-opencode', 'pi-rpc', 'agy-json', 'plain', 'auto'].includes(args.format)) {
    // usage-only must still honor its never-fail discipline
    if (args.usageOnly) { process.stdout.write('null\n'); return 0; }
    process.stderr.write('--format must be codex-chrome|jsonl|jsonl-opencode|pi-rpc|agy-json|plain|auto\n');
    return 2;
  }

  if (args.agyEnvelope) {
    if (!args.log || args.usageOnly || args.summary || args.run || args.manifest
        || args.list || args.reap) {
      process.stderr.write('--agy-envelope requires only --log <path>\n');
      return 2;
    }
    try {
      process.stdout.write(`${JSON.stringify(parseAgyEnvelopeFile(args.log))}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`agy envelope invalid: ${error.message}\n`);
      return 1;
    }
  }

  if (args.usageOnly) {
    usageOnly(args.log || '', args.format || 'auto');
    return 0;
  }

  if (args.reap) {
    if (!Number.isInteger(args.days) || args.days <= 0) {
      process.stderr.write('--days must be a positive integer\n');
      return 2;
    }
    const ens = ensuredManifestDir(args.dir);
    if (ens.error) return unusableRunsDir(ens.error);
    const out = reapRuns(ens.dir, args.days, args.dryRun, { testProcRoot: args.testProcRoot });
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }

  if (args.panels || args.panel) {
    const ens = ensuredManifestDir(args.dir);
    if (ens.error) return unusableRunsDir(ens.error);
    const dir = ens.dir;
    const nowMs = Date.now();
    const summarize = (m, file) => {
      const seats = (Array.isArray(m.seats) ? m.seats : []).map((s) => {
        const seat = { ...s };
        if (s.status === 'in_flight' && s.started_at) {
          seat.elapsed_seconds = Math.max(0, Math.floor((nowMs - Date.parse(s.started_at)) / 1000));
        }
        return seat;
      });
      // A dead owner must not report a live seat: Ctrl-C / SIGKILL skips end(), and
      // "seat in flight" about a process that died hours ago is exactly the false
      // claim this feature exists to remove (review 2026-08-21, MUST-FIX 3).
      const ownerProbe = Number.isInteger(m.pid) ? probePid(m.pid) : 'n/a';
      const ownerAlive = m.ended_at || ownerProbe === 'n/a' ? null : ownerProbe === 'alive';
      if (ownerAlive === false) {
        for (const s of seats) { if (s.status === 'in_flight') s.status = 'in_flight_stale'; }
      }
      const inFlight = seats.find((s) => s.status === 'in_flight' || s.status === 'in_flight_stale') || null;
      return {
        file,
        owner_alive: ownerAlive,
        ticket: m.ticket,
        logical_plan_id: m.logical_plan_id,
        generation: m.generation,
        verdict: m.verdict,
        started_at: m.started_at,
        updated_at: m.updated_at,
        ended_at: m.ended_at,
        deadline_remaining_seconds: m.ended_at || !m.deadline_at
          ? null
          : Math.floor((Date.parse(m.deadline_at) - nowMs) / 1000),
        seats_done: seats.filter((s) => s.status === 'done').length,
        seats_failed: seats.filter((s) => s.status === 'failed').length,
        seats_pending: seats.filter((s) => s.status === 'pending').length,
        seats_unratified: seats.filter((s) => s.unratified_available === true).length,
        in_flight: inFlight,
        seats,
      };
    };
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.startsWith('panel-') && f.endsWith('.manifest.json'));
    } catch (_e) { /* empty runs dir */ }
    if (args.panel) {
      let target = null;
      if (fs.existsSync(args.panel)) target = args.panel;
      else {
        const hits = files.filter((f) => f.startsWith(`panel-${args.panel}`) || f.startsWith(args.panel));
        if (hits.length === 1) target = path.join(dir, hits[0]);
        else {
          process.stderr.write(`panel not found or ambiguous (${hits.length} matches) for: ${args.panel}\n`);
          return 3;
        }
      }
      let m;
      try { m = readManifest(target); } catch (_e) {
        process.stdout.write(`${JSON.stringify({ error: 'panel manifest unreadable', file: target })}\n`);
        return 3;
      }
      process.stdout.write(`${JSON.stringify(summarize(m, target))}\n`);
      return 0;
    }
    const out = [];
    for (const f of files) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (!m || m.artifact_type !== 'plan_review_panel_manifest') continue;
        out.push(summarize(m, path.join(dir, f)));
      } catch (_e) { /* skip */ }
    }
    out.sort((a2v, b2v) => String(b2v.started_at || '').localeCompare(String(a2v.started_at || '')));
    // The array shape is the stable contract; truncation is reported on stderr so a panel
    // hidden by the default newest-10 cut is never silent. --limit <n|all> widens it.
    const limit = args.limit === 'all' ? out.length : (Number.isSafeInteger(Number(args.limit)) && Number(args.limit) >= 1 ? Number(args.limit) : 10);
    const truncated = out.length > limit;
    if (truncated) {
      process.stderr.write(`${JSON.stringify({ total: out.length, shown: limit, truncated: true, hint: 'use --limit <n|all> to list more' })}\n`);
    }
    process.stdout.write(`${JSON.stringify(out.slice(0, limit))}\n`);
    return 0;
  }

  if (args.reconcile) {
    if (args.list || args.reap || args.panels || args.panel || args.run || args.log || args.summary || args.usageOnly || args.agyEnvelope) {
      process.stderr.write('--reconcile counts manifests only; do not combine it with another mode\n');
      return 2;
    }
    const ens = ensuredManifestDir(args.dir);
    if (ens.error) return unusableRunsDir(ens.error);
    process.stdout.write(`${JSON.stringify(reconcileManifests(ens.dir))}\n`);
    return 0;
  }

  if (args.list) {
    const listed = listRuns({ dir: args.dir });
    if (!listed.dir) return unusableRunsDir(listed.reason);
    process.stdout.write(`${JSON.stringify(listed.rows)}\n`);
    return 0;
  }

  if (args.alive) {
    const ens = ensuredManifestDir(args.dir);
    if (ens.error) return unusableRunsDir(ens.error);
    for (const id of args.alive) {
      let alive = null;
      try {
        const m = readManifest(path.join(ens.dir, `${sanitizeRunId(id)}.manifest.json`));
        alive = m.ended_at ? false : probeAlive(m).alive; // same rule as buildStatus
      } catch (_e) { /* unreadable manifest: no answer */ }
      fs.writeSync(1, `${JSON.stringify({ run_id: id, alive })}\n`);
    }
    return 0;
  }

  if (args.mismatches) {
    if (args.list || args.reap || args.panels || args.panel || args.run || args.log || args.summary || args.usageOnly || args.agyEnvelope || args.reconcile) {
      process.stderr.write('--mismatches lists mismatched runs only; do not combine it with another mode\n');
      return 2;
    }
    const listed = listMismatches({ dir: args.dir });
    if (!listed.dir) return unusableRunsDir(listed.reason);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(listed.rows)}\n`);
    } else {
      for (const row of listed.rows) {
        process.stdout.write(`${row.run_id || ''} ${row.outcome_mismatch}\n`);
      }
    }
    return 0;
  }

  if (args.summary) {
    if (!args.log) { process.stderr.write('--summary requires --log <path>\n'); return 2; }
    const parsed = parseLog(args.log, args.format || 'auto');
    process.stdout.write(`${JSON.stringify({ events: parsed.events, tool_calls: parsed.tool_calls, last_action: parsed.last_action, tokens: parsed.tokens, usage_source: parsed.usage_source, log_bytes: parsed.log_bytes, format: parsed.format })}\n`);
    return 0;
  }

  let manifest = null;
  let manifestPath = null;
  if (args.run) {
    const ens = ensuredManifestDir(args.dir);
    if (ens.error) {
      process.stdout.write(`${JSON.stringify({ error: 'runs directory unusable', reason: ens.error, run_id: args.run })}\n`);
      return 4;
    }
    manifestPath = path.join(ens.dir, `${sanitizeRunId(args.run)}.manifest.json`);
    try {
      manifest = readManifest(manifestPath);
    } catch (_e) {
      process.stdout.write(`${JSON.stringify({ error: 'manifest not found or unreadable', run_id: args.run, manifest: manifestPath })}\n`);
      return 3;
    }
  } else if (args.manifest) {
    manifestPath = args.manifest;
    try {
      manifest = readManifest(manifestPath);
    } catch (_e) {
      process.stdout.write(`${JSON.stringify({ error: 'manifest not found or unreadable', manifest: manifestPath })}\n`);
      return 3;
    }
  } else if (!args.log) {
    process.stderr.write('need --run <run-id>, --manifest <path>, or --log <path> (see --help)\n');
    return 2;
  }

  const status = buildStatus(manifest, manifestPath, args.log || null, args.stallSecs, args.format || null);
  process.stdout.write(`${JSON.stringify(status)}\n`);
  return 0;
}

// exitCode, not process.exit(): exiting right after a large stdout write to a pipe truncates the output (the --list JSON of a
// few hundred manifests lost its tail, so every consumer parsed null and saw zero runs).
if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { manifestDir, ensuredManifestDir, listRuns, runStatus, outcomeMismatch, listMismatches, probeAlive };
