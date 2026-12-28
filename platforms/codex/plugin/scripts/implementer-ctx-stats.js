#!/usr/bin/env node
'use strict';
// implementer-ctx-stats: how much context do implementer runs really use, per engine, over the last N days.
// Numbers only. It reads model, token counts, timestamps, turn/tool counts, status, run_id and agent type, and NEVER
// message text, prompts, code or tool output: every emitted leaf is a number, null, or a fixed label built in this file.
// Sources (all read-only):
//   (a) dispatch run manifests  <runs-dir>/*.manifest.json         role, runner, model, started/ended epoch, final_status
//   (b) dispatch-usage ledger   <state-dir>/dispatch-usage-*.jsonl per-run usage (provider_response rows) and status
//   (c) result json             <results-dir>/result-*.json        usage.* and num_turns, matched on run_id only
//   (d) Claude subagent transcripts <projects-dir>/*/*/subagents/agent-*.jsonl  per-request message.usage only
// Missing numbers are reported as missing (null + a fixed reason code), never estimated.
// Usage: node scripts/implementer-ctx-stats.js [--days 7] [--json|--md] [--runs-dir D] [--state-dir D] [--results-dir D]
//        [--projects-dir D] [--now EPOCH_SEC]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stateDir } = require('./lib/state-dir');

const ENGINES = ['local-glm', 'local-27b', 'grok', 'neon', 'astra', 'sonnet-subagent', 'sonnet-subagent-wt', 'codex-terra'];

function classifyEngine(runner, model) {
  const r = String(runner || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  if (r === 'local') {
    if (/glm/.test(m)) return 'local-glm';
    if (/27b|qwen/.test(m)) return 'local-27b';
    return 'other:local';
  }
  if (r === 'grok') return 'grok';
  if (r === 'agy' && /neon/.test(m)) return 'neon';
  if (r === 'codex' && /astra/.test(m)) return 'astra';
  if (r === 'codex' && /terra/.test(m)) return 'codex-terra';
  if ((r === 'claude-native' || r === 'claude') && /sonnet/.test(m)) return 'sonnet-subagent';
  // fixed-label guarantee: only a short identifier may become part of the engine label; anything
  // else (pipes, newlines, overlong strings) falls back to the fixed bucket 'other:unknown'
  return /^[a-z0-9_-]{1,24}$/.test(r) ? 'other:' + r : 'other:unknown';
}

// nearest-rank percentile on an unsorted number array; null when empty
function percentile(arr, p) {
  const a = arr.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const k = Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1));
  return a[k];
}
function dist(arr, ps) {
  // sort once here (a is already a fresh filtered copy): max comes from the tail, never from
  // Math.max(...a), which spreads every sample onto the call stack and overflows past ~120k
  const a = arr.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((x, y) => x - y);
  const o = { n: a.length };
  for (const p of ps) o['p' + p] = percentile(a, p);
  o.max = a.length ? a[a.length - 1] : null;
  return o;
}
const SIZES = ['XS', 'S', 'M', 'L', 'XL'];
// Usage semantics differ by runner family, so cache is combined per runner, never one formula for all:
//   Anthropic family (claude, claude-native, cc-shim, claude-code): input_tokens EXCLUDES cache, so total input = input + cache_read + cache_creation
//   (transcripts and run totals carry all three). A receipt per_request_tokens row has only input_tokens and cached_input_tokens (no cache_creation
//   key, see lib/per-request-tokens.js KEYS), so receipt calls of this family are input + cached, which is the most the receipt records.
//   OpenAI-style (codex, grok, local/vLLM and any other runner): input_tokens (prompt_tokens) ALREADY INCLUDES the cached part
//   (cached_input_tokens is a subset of it), so input = input_tokens and cached is never added again; if input_tokens is absent, cached alone is used.
const CACHE_ADDITIVE = new Set(['claude-native', 'claude', 'cc-shim', 'claude-code']); // order keeps check-claude-spawn-sites S3 from reading a runner label as argv0
const cacheAdditive = (runner) => CACHE_ADDITIVE.has(String(runner || '').toLowerCase());
const UNLABELED = '未標';
// only the five size labels pass; anything else (absent, lowercase, free text) is null and lands in the 未標 group
const sizeOf = (v) => v === 'S_compile' ? 'S' : (typeof v === 'string' && SIZES.includes(v) ? v : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const sec = (t) => { const n = num(t); return n === null ? null : (n > 1e12 ? n / 1000 : n); };
const isoSec = (s) => { const t = Date.parse(s); return Number.isFinite(t) ? t / 1000 : null; };
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function listDir(d, re) { try { return fs.readdirSync(d).filter((f) => re.test(f)); } catch { return []; } }

// ---- per-run engines (manifests + ledger + results) ----
function collectRuns({ runsDir, stateDirPath, resultsDir, since }) {
  const runs = new Map();
  const get = (id) => { if (!runs.has(id)) runs.set(id, { id }); return runs.get(id); };
  for (const f of listDir(runsDir, /\.manifest\.json$/)) {
    const o = readJson(path.join(runsDir, f));
    if (!o || typeof o.run_id !== 'string' || o.role !== 'implementer') continue;
    const r = get(o.run_id);
    r.runner = o.runner; r.model = o.model;
    r.start = sec(o.started_epoch) ?? isoSec(o.started_at); r.end = sec(o.ended_epoch) ?? isoSec(o.ended_at);
    r.status = typeof o.final_status === 'string' ? o.final_status : r.status;
    // effort is a short setting label (low/medium/high ...); anything else is dropped so no free text can leak
    if (typeof o.effort === 'string' && /^[a-z]{2,10}$/.test(o.effort)) r.effort = o.effort;
    // When a manifest explicitly carries a top-level `size` key (even null or invalid), treat it as authoritative
    // so an explicit size:null (e.g. invalid override) is not re-read from brief_header.size; legacy manifests without
    // top-level `size` still fall back to brief_header.size.
    const mfSize = Object.prototype.hasOwnProperty.call(o, 'size') ? sizeOf(o.size) : sizeOf(o.brief_header && o.brief_header.size);
    if (mfSize !== null) r.size = mfSize;
  }
  for (const f of listDir(stateDirPath, /^dispatch-usage-.*\.jsonl$/)) {
    let txt = '';
    try { txt = fs.readFileSync(path.join(stateDirPath, f), 'utf8'); } catch { continue; }
    for (const line of txt.split('\n')) {
      if (!line) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (!o || typeof o.run_id !== 'string' || o.role !== 'implementer') continue;
      const r = get(o.run_id);
      r.runner = r.runner || o.runner; r.model = r.model || o.model;
      r.start = r.start ?? sec(o.started_at); r.end = r.end ?? sec(o.ended_at);
      if (typeof o.status === 'string' && o.status !== 'running') r.status = o.status;
      const u = o.usage || {};
      if (num(u.input_tokens) !== null) {
        r.input = num(u.input_tokens); r.output = num(u.output_tokens);
        r.cacheRead = num(u.cache_read_input_tokens); r.cacheCreate = num(u.cache_creation_input_tokens);
        r.reasoning = num(u.reasoning_tokens);
      }
      r.size = r.size || sizeOf(o.size);
      r.wall = num(o.wall_secs) ?? r.wall;
      if (Array.isArray(o.per_request_tokens)) r.receiptReqs = o.per_request_tokens;
    }
  }
  if (resultsDir) {
    for (const f of listDir(resultsDir, /^result.*\.json$/)) {
      const o = readJson(path.join(resultsDir, f));
      if (!o || typeof o.run_id !== 'string' || !runs.has(o.run_id)) continue;
      const r = runs.get(o.run_id); const u = o.usage || {};
      if (r.input == null && num(u.input_tokens) !== null) {
        r.input = num(u.input_tokens); r.output = num(u.output_tokens);
        r.cacheRead = num(u.cache_read_tokens) ?? num(u.cache_read_input_tokens);
        r.cacheCreate = num(u.cache_creation_input_tokens);
      }
      if (num(o.num_turns) !== null) r.turns = num(o.num_turns);
    }
  }
  const arr = [...runs.values()].filter((r) => r.start != null && r.start >= since);
  arr.ids = new Set([...runs.values()].filter((r) => /^(claude-native|claude)$/.test(String(r.runner))).map((r) => r.id));
  return arr;
}

// ---- Claude subagent transcripts: per-request numbers ----
function collectTranscripts({ projectsDir, since }) {
  const out = [];
  for (const proj of listDir(projectsDir, /./)) {
    const pd = path.join(projectsDir, proj);
    for (const ses of listDir(pd, /./)) {
      const sd = path.join(pd, ses, 'subagents');
      for (const f of listDir(sd, /^agent-.*\.jsonl$/)) {
        const meta = readJson(path.join(sd, f.replace(/\.jsonl$/, '.meta.json'))) || {};
        // only the agent type label and the worktree flag are read from the meta file (never the description)
        const type = typeof meta.agentType === 'string' ? meta.agentType : '';
        if (type !== 'general-purpose' && type !== 'claude' && type !== 'autopilot:implementer') continue;
        let txt = '';
        try { txt = fs.readFileSync(path.join(sd, f), 'utf8'); } catch { continue; }
        const reqs = new Map(); let tools = 0; let first = null; let last = null; let thinkingCfg = null;
        for (const line of txt.split('\n')) {
          if (!line) continue;
          let o; try { o = JSON.parse(line); } catch { continue; }
          const ts = isoSec(o.timestamp);
          if (o.type === 'api-request' && o.params && o.params.thinking && typeof o.params.thinking.type === 'string') {
            thinkingCfg = o.params.thinking.type;
          }
          if (o.type !== 'assistant' || !o.message || !o.message.usage) continue;
          if (ts !== null) { if (first === null || ts < first) first = ts; if (last === null || ts > last) last = ts; }
          const m = o.message; const u = m.usage;
          if (!/sonnet/i.test(String(m.model || ''))) continue;
          if (Array.isArray(m.content)) for (const b of m.content) if (b && b.type === 'tool_use') tools++;
          const id = typeof m.id === 'string' ? m.id : String(reqs.size);
          const cur = reqs.get(id) || { seq: reqs.size, in: 0, cr: 0, cc: 0, out: 0, think: 0, stop: null, hasThinkBlock: false };
          cur.in = Math.max(cur.in, num(u.input_tokens) || 0); cur.cr = Math.max(cur.cr, num(u.cache_read_input_tokens) || 0);
          cur.cc = Math.max(cur.cc, num(u.cache_creation_input_tokens) || 0); cur.out = Math.max(cur.out, num(u.output_tokens) || 0);
          const td = u.output_tokens_details && num(u.output_tokens_details.thinking_tokens);
          cur.think = Math.max(cur.think, td || 0);
          if (typeof m.stop_reason === 'string') cur.stop = m.stop_reason;
          if (Array.isArray(m.content) && m.content.some((b) => b && b.type === 'thinking')) cur.hasThinkBlock = true;
          reqs.set(id, cur);
        }
        if (!reqs.size || first === null || first < since) continue;
        out.push({ type, toolUseId: typeof meta.toolUseId === 'string' ? meta.toolUseId : null, worktree: meta.spawnedWithWorktree === true, thinkingCfg, tools, start: first, end: last, reqs: [...reqs.values()].sort((a, b) => a.seq - b.seq) });
      }
    }
  }
  return out;
}

// ---- concurrency: sweep over [start,end] intervals; typical = time-weighted median while >=1 running ----
function concurrency(intervals) {
  const iv = intervals.filter((x) => x.start != null && x.end != null && x.end >= x.start);
  if (!iv.length) return { intervals: 0, typical: null, peak: null };
  const ev = [];
  for (const x of iv) { ev.push([x.start, 1]); ev.push([x.end, -1]); }
  // same timestamp: open (+1) before close (-1) so a zero-length interval counts as concurrency 1
  ev.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let cur = 0; let peak = 0; let prev = ev[0][0]; const weight = {};
  for (const [t, d] of ev) {
    if (cur > 0 && t > prev) weight[cur] = (weight[cur] || 0) + (t - prev);
    cur += d; if (cur > peak) peak = cur; prev = t;
  }
  const levels = Object.keys(weight).map(Number).sort((a, b) => a - b);
  const total = levels.reduce((s, k) => s + weight[k], 0);
  let acc = 0; let typical = null;
  for (const k of levels) { acc += weight[k]; if (acc >= total / 2) { typical = k; break; } }
  return { intervals: iv.length, typical, peak };
}

// Per-call and per-task numbers for one group of runs (rs) and matched transcripts (ts). Numbers only.
//   calls: every request: transcript requests (in+cache read+cache create) and receipt per_request_tokens of any engine
//          (Anthropic family: input_tokens + cached_input_tokens; OpenAI-style: input_tokens, see CACHE_ADDITIVE); usage-less receipt rows count in n_usage_null.
//   tasks: one per transcript, plus one per run that carries a receipt and has no transcript: peak = largest single request input,
//          cumulative = sum of request inputs, reqs = request count.
function groupMetrics(rs, ts) {
  const callIn = []; const callOut = []; const peak = []; const cum = []; const reqs = [];
  let nullUsage = 0;
  const rn = (q, k) => (q && typeof q[k] === 'number' && Number.isFinite(q[k]) ? q[k] : null);
  const task = (ins) => { if (!ins.length) return; peak.push(ins.reduce((a, b) => (b > a ? b : a), 0)); cum.push(ins.reduce((a, b) => a + b, 0)); reqs.push(ins.length); };
  for (const t of ts) {
    const tin = (q) => (q.in || 0) + (q.cr || 0) + (q.cc || 0); // a missing field counts as 0, never NaN
    const ins = t.reqs.map(tin);
    for (const q of t.reqs) { callIn.push(tin(q)); callOut.push(q.out); }
    task(ins);
  }
  const tsIds = new Set(ts.map((t) => t.toolUseId));
  for (const r of rs) {
    if (!Array.isArray(r.receiptReqs) || !r.receiptReqs.length || r.hasTranscript || tsIds.has(r.id)) continue; // a run with a matched transcript is counted from the transcript only
    const ins = [];
    for (const q of r.receiptReqs) {
      const i = rn(q, 'input_tokens'); const c = rn(q, 'cached_input_tokens'); const o = rn(q, 'output_tokens');
      if (i === null && c === null && o === null) { nullUsage++; continue; }
      if (i !== null || c !== null) { const v = cacheAdditive(r.runner) ? (i || 0) + (c || 0) : (i !== null ? i : c); ins.push(v); callIn.push(v); }
      if (o !== null) callOut.push(o);
    }
    task(ins);
  }
  const withU = rs.filter((r) => r.input != null);
  return {
    n_runs: rs.length, n_transcripts: ts.length,
    call_input: dist(callIn, [50, 90]), call_output: dist(callOut, [50, 90]), n_usage_null: nullUsage,
    task_peak_input: dist(peak, [50, 90]), task_cum_input: dist(cum, [50, 90]), task_reqs: dist(reqs, [50, 90]),
    run_input: dist(withU.map((r) => (cacheAdditive(r.runner) ? r.input + (r.cacheRead || 0) + (r.cacheCreate || 0) : r.input)), [50, 90]),
  };
}

const TRUNC = new Set(['truncated']);
function buildStats(opts) {
  const since = opts.now - opts.days * 86400;
  const runs = collectRuns({ runsDir: opts.runsDir, stateDirPath: opts.stateDirPath, resultsDir: opts.resultsDir, since });
  // a transcript counts as an implementer only if its toolUseId is a run_id the ledger recorded with role=implementer
  const trs = collectTranscripts({ projectsDir: opts.projectsDir, since }).filter((t) => t.toolUseId && runs.ids.has(t.toolUseId));
  const eng = {};
  const slot = (e) => (eng[e] = eng[e] || { runs: [], trs: [] });
  for (const r of runs) slot(classifyEngine(r.runner, r.model)).runs.push(r);
  const sizeById = new Map(runs.map((r) => [r.id, r.size || null]));
  for (const t of trs) t.size = sizeById.get(t.toolUseId) || null;
  // Join key: a claude-native run_id IS the Agent tool_use id (hooks/dispatch-model-guard.js: run_id = input.tool_use_id) and a transcript's
  // meta toolUseId is that same id, so toolUseId === run id (locked by test 16). Run ids are unique (collectRuns keys a Map by run_id).
  // hasTranscript is set on the run itself from the transcripts that are counted: every matched transcript, worktree or not, enters the
  // 'sonnet-subagent' bucket (the -wt bucket is only a duplicate view and is excluded from totals), so the run's receipt is skipped in every
  // grouping (engine, size, overall) even when the run and its transcript land in different engine buckets.
  const trIds = new Set(trs.map((t) => t.toolUseId));
  for (const r of runs) r.hasTranscript = trIds.has(r.id);
  for (const t of trs) { slot('sonnet-subagent').trs.push(t); if (t.worktree) slot('sonnet-subagent-wt').trs.push(t); }
  for (const e of ENGINES) slot(e);
  const result = { window_days: opts.days, now_epoch: opts.now, engines: {} };
  const names = [...new Set([...ENGINES, ...Object.keys(eng)])];
  const all = [];
  const allRuns = []; const allTrs = [];
  for (const e of names) {
    const { runs: rs, trs: ts } = eng[e];
    const missing = [];
    const o = { n_runs: e === 'sonnet-subagent-wt' ? ts.length : rs.length, n_transcripts: ts.length };
    // per-run totals
    const withU = rs.filter((r) => r.input != null);
    o.per_run = {
      n_with_usage: withU.length,
      input_tokens: dist(withU.map((r) => r.input), [50, 90, 99]),
      cache_read_tokens: dist(withU.map((r) => r.cacheRead), [50, 90]),
      output_tokens: dist(withU.map((r) => r.output), [50, 90]),
      cache_hit_ratio: (() => { const a = withU.filter((r) => r.cacheRead != null); const i = a.reduce((s, r) => s + r.input, 0); const c = a.reduce((s, r) => s + r.cacheRead, 0); return a.length && i + c > 0 ? c / (i + c) : null; })(),
      reasoning_tokens_n: withU.filter((r) => r.reasoning != null).length,
      turns: dist(rs.map((r) => r.turns), [50, 90]),
      mean_input_per_request: dist(withU.filter((r) => r.turns > 0).map((r) => (r.input + (r.cacheRead || 0)) / r.turns), [50, 90]),
      wall_secs: dist(rs.map((r) => r.wall ?? (r.end != null && r.start != null ? r.end - r.start : null)), [50, 90]),
    };
    o.effort_counts = rs.reduce((a, r) => { if (r.effort) a[r.effort] = (a[r.effort] || 0) + 1; return a; }, {});
    o.status_truncated = rs.filter((r) => TRUNC.has(r.status)).length;
    // per-request (transcripts)
    const reqs = ts.flatMap((t) => t.reqs);
    const inLen = reqs.map((q) => q.in + q.cr + q.cc);
    o.per_request = {
      n: reqs.length,
      input_len: dist(inLen, [50, 90, 99]),
      output_tokens: dist(reqs.map((q) => q.out), [50, 90]),
      cache_hit_ratio: reqs.length && inLen.reduce((s, x) => s + x, 0) > 0 ? reqs.reduce((s, q) => s + q.cr, 0) / inLen.reduce((s, x) => s + x, 0) : null,
      thinking_tokens_share_of_output: reqs.length && reqs.reduce((s, q) => s + q.out, 0) > 0 ? reqs.reduce((s, q) => s + q.think, 0) / reqs.reduce((s, q) => s + q.out, 0) : null,
      requests_with_thinking_tokens: reqs.filter((q) => q.think > 0).length,
      requests_with_thinking_block: reqs.filter((q) => q.hasThinkBlock).length,
      stop_max_tokens: reqs.filter((q) => q.stop === 'max_tokens' || q.stop === 'model_context_window_exceeded').length,
    };
    const receiptReqs = rs.flatMap((r) => (Array.isArray(r.receiptReqs) ? r.receiptReqs : []));
    const receiptNum = (q, k) => (q && typeof q[k] === 'number' && Number.isFinite(q[k]) ? q[k] : null);
    o.per_request_receipt = {
      n_runs_with_receipt: rs.filter((r) => Array.isArray(r.receiptReqs) && r.receiptReqs.length > 0).length,
      n: receiptReqs.length,
      n_usage_null: receiptReqs.filter((q) => receiptNum(q, 'input_tokens') === null && receiptNum(q, 'cached_input_tokens') === null && receiptNum(q, 'output_tokens') === null).length,
      input_tokens: dist(receiptReqs.map((q) => receiptNum(q, 'input_tokens')), [50, 90]),
      cached_input_tokens: dist(receiptReqs.map((q) => receiptNum(q, 'cached_input_tokens')), [50, 90]),
      output_tokens: dist(receiptReqs.map((q) => receiptNum(q, 'output_tokens')), [50, 90]),
    };
    o.per_task = {
      peak_ctx_last3: dist(ts.map((t) => Math.max(...t.reqs.slice(-3).map((q) => q.in + q.cr + q.cc))), [50, 90]),
      turns: dist(ts.map((t) => t.reqs.length), [50, 90]),
      tool_calls: dist(ts.map((t) => t.tools), [50, 90]),
      thinking_config_counts: ts.reduce((a, t) => { const k = t.thinkingCfg === null ? 'unknown' : (/^(disabled|none)$/.test(t.thinkingCfg) ? 'off' : 'on'); a[k] = (a[k] || 0) + 1; return a; }, {}),
    };
    // concurrency: ledger runs plus transcript spans (span of one agent = first..last assistant timestamp)
    const ivs = (/^sonnet-subagent/.test(e) ? [] : rs).map((r) => ({ start: r.start, end: r.end ?? (r.wall != null ? r.start + r.wall : null) })).concat(ts.map((t) => ({ start: t.start, end: t.end })));
    o.concurrency = concurrency(ivs);
    o.group = groupMetrics(rs, ts);
    o.by_size = {};
    for (const lab of [...SIZES, UNLABELED]) {
      const a = rs.filter((x) => (x.size || UNLABELED) === lab); const b = ts.filter((x) => (x.size || UNLABELED) === lab);
      if (a.length || b.length) o.by_size[lab] = groupMetrics(a, b);
    }
    if (!/-wt$/.test(e)) { allRuns.push(...rs); allTrs.push(...ts); }
    if (!/-wt$/.test(e)) all.push(...ivs);
    // missing codes (fixed strings)
    if (!rs.length && !ts.length) missing.push('no_samples');
    if (rs.length && !withU.length) missing.push('per_run_usage_tokens_missing');
    // transcripts are a source for turns and reasoning tokens too: when ts has data, these fields are not missing
    if (rs.length && !ts.length && !rs.some((r) => r.turns != null)) missing.push('num_turns_missing');
    if (rs.length && !o.per_request.requests_with_thinking_tokens && !withU.some((r) => r.reasoning != null)) missing.push('reasoning_tokens_missing');
    if (!ts.length && rs.length) missing.push('per_request_tokens_missing');
    if (rs.length && o.per_request_receipt.n === 0) missing.push('per_request_receipt_missing');
    if (rs.length && !/^sonnet-subagent/.test(e) && !rs.some((r) => r.end != null)) missing.push('end_time_missing');
    o.missing = missing;
    result.engines[e] = o;
  }
  result.overall_concurrency = concurrency(all);
  result.by_size = {};
  for (const lab of [...SIZES, UNLABELED]) {
    const a = allRuns.filter((x) => (x.size || UNLABELED) === lab); const b = allTrs.filter((x) => (x.size || UNLABELED) === lab);
    if (a.length || b.length) result.by_size[lab] = groupMetrics(a, b);
  }
  return result;
}

function fmt(v) { return v === null || v === undefined ? '缺' : (Number.isInteger(v) ? String(v) : v.toFixed(3)); }
function dstr(d, keys) { return d.n ? keys.map((k) => k + '=' + fmt(d[k])).join(' ') + ' (n=' + d.n + ')' : '缺'; }
function renderMd(r) {
  const L = ['# implementer 上下文量測（近 ' + r.window_days + ' 天）', '', '| 引擎 | 樣本 | 每請求輸入長度 p50/p90/p99/max | 峰值上下文(末3輪) p50/p90/max | 每請求輸出 p50/p90 | 輪數 p50/p90 | 工具呼叫 p50/p90 | 快取命中 | 思考 token 佔輸出 | 併發 常態/尖峰 | 撞上限/截斷 |', '|---|---|---|---|---|---|---|---|---|---|---|'];
  for (const [e, o] of Object.entries(r.engines)) {
    const rq = o.per_request; const pt = o.per_task; const pr = o.per_run;
    const turns = pt.turns.n ? pt.turns : pr.turns;
    L.push('| ' + [e, 'runs=' + o.n_runs + ' transcripts=' + o.n_transcripts + ' runs含usage=' + pr.n_with_usage,
      rq.n ? [rq.input_len.p50, rq.input_len.p90, rq.input_len.p99, rq.input_len.max].map(fmt).join('/') + ' (req=' + rq.n + ')' : (pr.mean_input_per_request.n ? '每請求均值 p50/p90=' + fmt(pr.mean_input_per_request.p50) + '/' + fmt(pr.mean_input_per_request.p90) + ' (n=' + pr.mean_input_per_request.n + ')' : '缺'),
      pt.peak_ctx_last3.n ? [pt.peak_ctx_last3.p50, pt.peak_ctx_last3.p90, pt.peak_ctx_last3.max].map(fmt).join('/') : '缺',
      rq.n ? fmt(rq.output_tokens.p50) + '/' + fmt(rq.output_tokens.p90) : (pr.output_tokens.n ? '每 run 總輸出 ' + fmt(pr.output_tokens.p50) + '/' + fmt(pr.output_tokens.p90) + ' (n=' + pr.output_tokens.n + ')' : '缺'),
      turns.n ? fmt(turns.p50) + '/' + fmt(turns.p90) + ' (n=' + turns.n + ')' : '缺',
      pt.tool_calls.n ? fmt(pt.tool_calls.p50) + '/' + fmt(pt.tool_calls.p90) : '缺',
      fmt(rq.n ? rq.cache_hit_ratio : pr.cache_hit_ratio),
      rq.n ? fmt(rq.thinking_tokens_share_of_output) + ' (有思考 token 的請求 ' + rq.requests_with_thinking_tokens + '/' + rq.n + ')' : (pr.reasoning_tokens_n ? '有欄 n=' + pr.reasoning_tokens_n : '缺 token 欄' + (Object.keys(o.effort_counts).length ? '; manifest effort=' + Object.entries(o.effort_counts).map(([k, v]) => k + ':' + v).join(',') : '')),
      o.concurrency.intervals ? (o.concurrency.typical == null ? '—' : o.concurrency.typical) + '/' + (o.concurrency.peak == null ? '—' : o.concurrency.peak) + ' (n=' + o.concurrency.intervals + ')' : '缺',
      (o.status_truncated + rq.stop_max_tokens) + ' (status truncated=' + o.status_truncated + ', stop max_tokens/ctx=' + rq.stop_max_tokens + ')'].join(' | ') + ' |');
  }
  L.push('', '每請求（收據 per_request_tokens）：');
  for (const [e, o] of Object.entries(r.engines)) {
    const p = o.per_request_receipt;
    L.push('- ' + e + ': n=' + p.n + ' usage缺=' + p.n_usage_null + ' n_runs_with_receipt=' + p.n_runs_with_receipt
      + ' input ' + dstr(p.input_tokens, ['p50', 'p90', 'max'])
      + ' cached ' + dstr(p.cached_input_tokens, ['p50', 'p90', 'max'])
      + ' output ' + dstr(p.output_tokens, ['p50', 'p90', 'max']));
  }
  const gline = (m) => 'runs=' + m.n_runs + ' 呼叫輸入 ' + dstr(m.call_input, ['p50', 'p90', 'max']) + ' 呼叫輸出 ' + dstr(m.call_output, ['p50', 'p90', 'max'])
    + ' 每任務峰值 ' + dstr(m.task_peak_input, ['p50', 'p90', 'max']) + ' 每任務累計 ' + dstr(m.task_cum_input, ['p50', 'p90', 'max'])
    + ' 每任務請求數 ' + dstr(m.task_reqs, ['p50', 'p90', 'max']) + ' usage缺=' + m.n_usage_null;
  L.push('', '分組（引擎 x 大小；每次呼叫、每任務峰值與累計、請求數）：');
  for (const [e, o] of Object.entries(r.engines)) {
    if (/-wt$/.test(e)) continue;
    for (const [lab, m] of Object.entries(o.by_size)) L.push('- ' + e + ' / ' + lab + ': ' + gline(m));
  }
  L.push('', '依大小（全引擎）：');
  for (const [lab, m] of Object.entries(r.by_size)) L.push('- ' + lab + ': ' + gline(m));
  L.push('', '全引擎同時在跑的實作者：常態=' + fmt(r.overall_concurrency.typical) + ' 尖峰=' + fmt(r.overall_concurrency.peak) + ' (有起訖的 run=' + r.overall_concurrency.intervals + ')', '', '缺欄位（固定代碼）：');
  for (const [e, o] of Object.entries(r.engines)) if (o.missing.length) L.push('- ' + e + ': ' + o.missing.join(', '));
  return L.join('\n') + '\n';
}

function parseArgs(argv) {
  const a = { days: 7, format: 'json' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--days') a.days = Number(argv[++i]);
    else if (k === '--json') a.format = 'json';
    else if (k === '--md') a.format = 'md';
    else if (k === '--runs-dir') a.runsDir = argv[++i];
    else if (k === '--state-dir') a.stateDirPath = argv[++i];
    else if (k === '--results-dir') a.resultsDir = argv[++i];
    else if (k === '--projects-dir') a.projectsDir = argv[++i];
    else if (k === '--now') a.now = Number(argv[++i]);
    else { process.stderr.write('usage: implementer-ctx-stats.js [--days N] [--json|--md] [--runs-dir D] [--state-dir D] [--results-dir D] [--projects-dir D]\n'); process.exit(2); }
  }
  if (!(a.days > 0)) { process.stderr.write('--days must be > 0\n'); process.exit(2); }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  a.runsDir = a.runsDir || path.join(process.env.XDG_RUNTIME_DIR || '/run/user/' + uid, 'autopilot', 'autopilot-dispatch-runs');
  a.stateDirPath = a.stateDirPath || stateDir();
  a.projectsDir = a.projectsDir || path.join(os.homedir(), '.claude', 'projects');
  a.now = a.now || Date.now() / 1000;
  return a;
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  const r = buildStats(a);
  process.stdout.write(a.format === 'md' ? renderMd(r) : JSON.stringify(r, null, 2) + '\n');
}

module.exports = { classifyEngine, percentile, dist, concurrency, collectRuns, collectTranscripts, buildStats, renderMd, groupMetrics, ENGINES, SIZES, UNLABELED };
