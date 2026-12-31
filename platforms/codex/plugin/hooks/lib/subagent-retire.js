'use strict';
// subagent-retire — pure decision logic for retiring a subagent that has
// compacted too often or grown too large. Advisory only: callers must never
// deny on this. Fail-open: unknown / unreadable input means "no signal".
// Fleet-Task: 01MAWK09CCK6Q6D5X9TJ4MPBHS

const fs = require('fs');
const path = require('path');

const DEFAULT_COMPACTION_LIMIT = 2; // retire after this many compactions
const DEFAULT_CONTEXT_LIMIT = 250000; // retire at/above this many context tokens

function envInt(name, fallback, env = process.env) {
  const raw = String((env && env[name]) || '').trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function thresholds(env = process.env) {
  return {
    compactions: envInt('AUTOPILOT_SUBAGENT_RETIRE_COMPACTIONS', DEFAULT_COMPACTION_LIMIT, env),
    contextTokens: envInt('AUTOPILOT_SUBAGENT_RETIRE_CONTEXT_TOKENS', DEFAULT_CONTEXT_LIMIT, env),
  };
}

function isCompactBoundary(line) {
  if (!String(line || '').includes('compact_boundary')) return false;
  try {
    const o = JSON.parse(line);
    return !!o && o.type === 'system' && o.subtype === 'compact_boundary';
  } catch { return false; }
}

function usageTokens(line) {
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  const msg = o && o.message && typeof o.message === 'object' ? o.message : null;
  const u = msg && msg.usage ? msg.usage : (o && o.usage ? o.usage : null);
  if (!u || typeof u !== 'object') return null;
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const total = n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens);
  return total > 0 ? total : null;
}

// Scan a transcript (text or file) for compaction count and latest context size.
// A compact_boundary invalidates usage rows behind it (same rule as
// hooks/context-budget-lib.js): only usage after the last boundary counts.
function analyzeTranscriptText(text) {
  let compactions = 0;
  let contextTokens = null;
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    if (isCompactBoundary(line)) { compactions++; contextTokens = null; continue; }
    const t = usageTokens(line);
    if (t !== null) contextTokens = t;
  }
  return { compactions, contextTokens };
}

function analyzeTranscriptFile(filePath) {
  try {
    return analyzeTranscriptText(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return { compactions: 0, contextTokens: null, unreadable: true };
  }
}

// Nested-parent fix: when a subagent dispatches a child, transcript_path is
// still the MAIN transcript; the child's own transcript is agent-<id>.jsonl
// inside <dirname(transcript_path)>/<session_id>/subagents (or beside it).
// Retire decisions must read the child's own transcript, not the parent's.
// Returns the own-transcript path, or null when it cannot be determined.
function ownTranscriptPath(payload) {
  const p = payload || {};
  const agentId = typeof p.agent_id === 'string' ? p.agent_id.trim() : '';
  const tp = typeof p.transcript_path === 'string' ? p.transcript_path : '';
  if (agentId && tp) {
    const dir = path.dirname(tp);
    const sessionId = typeof p.session_id === 'string' ? p.session_id.trim() : '';
    const candidates = [];
    if (sessionId) candidates.push(path.join(dir, sessionId, 'subagents', `agent-${agentId}.jsonl`));
    candidates.push(
      path.join(dir, 'subagents', `agent-${agentId}.jsonl`),
      path.join(dir, `agent-${agentId}.jsonl`),
    );
    for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch { /* next */ } }
    // Prefer the conventional layout even when not yet on disk.
    return candidates[0];
  }
  return tp || null;
}

function shouldRetire(stats, limits = thresholds()) {
  const reasons = [];
  if (limits.compactions > 0 && stats && stats.compactions >= limits.compactions) {
    reasons.push(`compacted ${stats.compactions} times (>= ${limits.compactions})`);
  }
  if (limits.contextTokens > 0 && stats && typeof stats.contextTokens === 'number'
    && stats.contextTokens >= limits.contextTokens) {
    reasons.push(`context ${stats.contextTokens} tokens (>= ${limits.contextTokens})`);
  }
  return { retire: reasons.length > 0, reasons };
}

function retireAdvice(stats, limits = thresholds()) {
  const { retire, reasons } = shouldRetire(stats, limits);
  if (!retire) return '';
  return `subagent-retire: ADVISORY: this subagent should be retired and replaced with a fresh one (${reasons.join('; ')}). Hand off state first; do not keep dispatching on a compacted / oversized context.`;
}

module.exports = {
  DEFAULT_COMPACTION_LIMIT,
  DEFAULT_CONTEXT_LIMIT,
  thresholds,
  isCompactBoundary,
  usageTokens,
  analyzeTranscriptText,
  analyzeTranscriptFile,
  ownTranscriptPath,
  shouldRetire,
  retireAdvice,
};
