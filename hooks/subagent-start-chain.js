#!/usr/bin/env node
'use strict';
/**
 * subagent-start-chain — the SubagentStart chain (one host invocation instead of three).
 *
 * Formerly three separate registrations in hooks.json, in this order:
 *   awaiting-owner (no timeout: the host default, 60 s), subagent-refill (timeout 5), lease-progress-emit (timeout 10).
 * All three are fail-open observers on SubagentStart: none denies, none exits non-zero, and none
 * writes stdout for this event (awaiting-owner only stamps the agent, subagent-refill only
 * records child-start, lease-progress-emit only sends an `accepted` event). The chain keeps that
 * contract, but each member runs as its OWN child process (spawnSync, its former registration
 * timeout as the child's `timeout` with SIGKILL): a member blocked in a native syscall (a
 * blocking read, a hung child of its own) cannot be cut by an in-process vm timer, so a slow
 * member must not take the members after it down with it. A timeout drops only that member —
 * stdout it already produced is still forwarded — and the rest run in registration order.
 * Pure additionalContext objects are merged in registration order into one output, as before.
 * The chain always exits 0.
 *
 * hooks.json gives this one registration the sum of the three member caps plus margin
 * (60 + 5 + 10 + 5 = 80), so the host never kills the chain while a member is still allowed
 * to run. runSubagentStart(stdin, load, memberStems) with a `load` runs members in-process via
 * capture() (post-tool-chain-lib) for unit tests; the CLI path (no `load`) spawns children.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync: realSpawnSync } = require('child_process');
const { capture, readStdin, writeAll } = require('./post-tool-chain-lib.js');
const { parsePureContext } = require('./_shared/hook-output.js');
const procRowMod = require('./_shared/proc-row.js');
const procRow = procRowMod.arm('subagent-start-chain');

const MEMBERS = [
  { stem: 'awaiting-owner', capMs: 60000 },
  { stem: 'subagent-refill', capMs: 5000 },
  { stem: 'lease-progress-emit', capMs: 10000 },
  { stem: 'knowledge-start', capMs: 5000 },
];

// knowledge-start (Fleet-Task 01MB001WDZ2GFREYMG8AYNV0H9): on SubagentStart, query the
// target repo's own fleet-library lookup (scripts/knowledge-lookup.py, via the shared
// scripts/lib/knowledge-attach.js — the same function dispatch-hetero.sh uses) and, on a
// hit, deliver the trimmed result (≤3 entries, ≤600 chars, with source) as
// additionalContext. The SubagentStart payload carries no prompt and no tool_use id, so
// the query is bound only when the last assistant message in the parent transcript
// contains exactly ONE Agent/Task tool_use — parallel dispatches put several in one
// message, and picking the last would attach the wrong agent's lookup. Ambiguous (or
// absent) prompts deliver nothing. It never blocks the start: every failure still exits 0 with no
// stdout, and the outcome (including the distinct absent reason and no_repo/no_prompt)
// is appended to <state>/knowledge-lookup.jsonl. Unlike the other members it runs
// in-process here (both load and CLI paths): its own child processes (git rev-parse and
// knowledge-attach.js) are each timeout-bounded, and a spawn-per-member hop would buy
// nothing the bounds do not already give.
const KNOWLEDGE_MARKER = '<!-- knowledge-lookup -->';
const KNOWLEDGE_TRANSCRIPT_TAIL = 256 * 1024;

function knowledgeRecord(payload, repo, outcome) {
  try {
    const { stateDir } = require('../scripts/lib/state-dir');
    const dir = stateDir(process.env);
    fs.mkdirSync(dir, { recursive: true });
    const row = {
      at: new Date().toISOString(), event: 'SubagentStart',
      session_id: payload.session_id || null, agent_id: payload.agent_id || null,
      agent_type: payload.agent_type || null, repo: repo || null, ...outcome,
    };
    fs.appendFileSync(path.join(dir, 'knowledge-lookup.jsonl'), JSON.stringify(row) + '\n');
  } catch { /* recording is best effort; the start must never block on it */ }
}

// The prompt bound to the starting agent, or null when it cannot be identified
// unambiguously. The payload has no tool_use id, so only a last assistant message
// with exactly one Agent/Task tool_use names this agent's prompt; a parallel batch
// (several tool_uses in that message) is ambiguous — return null rather than bind
// the last one and leak a sibling agent's lookup into this start.
function findAgentPrompt(transcriptPath) {
  try {
    const size = fs.statSync(transcriptPath).size;
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const len = Math.min(size, KNOWLEDGE_TRANSCRIPT_TAIL);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let prompts = null;
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.includes('"Agent"') && !line.includes('"Task"')) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || row.type !== 'assistant') continue;
        const content = row.message && Array.isArray(row.message.content) ? row.message.content : [];
        const found = [];
        for (const block of content) {
          if (block && block.type === 'tool_use' && (block.name === 'Agent' || block.name === 'Task')) {
            // Count every dispatch before judging any prompt: an empty/invalid
            // prompt still makes a parallel batch ambiguous.
            found.push(block.input && typeof block.input.prompt === 'string' && block.input.prompt.trim()
              ? block.input.prompt : null);
          }
        }
        if (found.length) prompts = found; // last dispatching assistant message wins
      }
      if (!prompts) return { prompt: null, ambiguous: false };
      if (prompts.length !== 1) return { prompt: null, ambiguous: true };
      return { prompt: prompts[0], ambiguous: false }; // null when the single prompt is unusable
    } finally { fs.closeSync(fd); }
  } catch { return { prompt: null, ambiguous: false }; }
}

function lastAgentPrompt(transcriptPath) {
  return findAgentPrompt(transcriptPath).prompt;
}

function runKnowledgeStart(text, opts) {
  const empty = { out: Buffer.alloc(0), err: Buffer.alloc(0) };
  let payload;
  try { payload = JSON.parse(String(text || '')); } catch { return empty; }
  if (!payload || payload.hook_event_name !== 'SubagentStart') return empty;
  const spawnSync = (opts && opts.spawnSync) || realSpawnSync;
  let repo = null;
  try {
    const r = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: payload.cwd || undefined, encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL',
    });
    if (r.status === 0 && typeof r.stdout === 'string' && r.stdout.trim()) repo = r.stdout.trim();
  } catch { /* no repo: recorded below */ }
  if (!repo) {
    knowledgeRecord(payload, null, { result: 'skipped', reason: 'no_repo', bytes: 0, ms: 0 });
    return empty;
  }
  const { prompt, ambiguous } = findAgentPrompt(payload.transcript_path);
  if (!prompt) {
    knowledgeRecord(payload, repo, { result: 'skipped', reason: ambiguous ? 'ambiguous_prompt' : 'no_prompt', bytes: 0, ms: 0 });
    return empty;
  }
  const os = require('os');
  let tmp = null;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-start-'));
    const brief = path.join(tmp, 'brief.md');
    const out = path.join(tmp, 'out.md');
    fs.writeFileSync(brief, prompt, { mode: 0o600 });
    const tool = path.join(__dirname, '..', 'scripts', 'lib', 'knowledge-attach.js');
    const r = spawnSync(process.execPath, [tool, '--repo', repo, '--brief', brief, '--out', out, '--timeout-ms', '2000'], {
      encoding: 'utf8', timeout: 4000, killSignal: 'SIGKILL',
    });
    let verdict = null;
    if (r && typeof r.stdout === 'string' && r.stdout.trim()) {
      try { verdict = JSON.parse(r.stdout.trim().split('\n')[0]); } catch { verdict = null; }
    }
    if (!verdict) {
      knowledgeRecord(payload, repo, { result: 'skipped', reason: 'lookup_failed', bytes: 0, ms: 0 });
      return empty;
    }
    const outcome = { result: verdict.result, bytes: verdict.bytes || 0, ms: verdict.ms || 0 };
    if (verdict.reason) outcome.reason = verdict.reason;
    if (verdict.rules) outcome.rules = verdict.rules;
    knowledgeRecord(payload, repo, outcome);
    if (verdict.result !== 'attached' || !fs.existsSync(out)) return empty;
    const attached = fs.readFileSync(out, 'utf8');
    const idx = attached.split('\n').findIndex((l) => l.trim() === KNOWLEDGE_MARKER);
    if (idx < 0) return empty;
    const context = attached.split('\n').slice(idx + 1).join('\n').trim();
    if (!context) return empty;
    return {
      out: Buffer.from(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: context } }) + '\n'),
      err: Buffer.alloc(0),
    };
  } catch {
    knowledgeRecord(payload, repo, { result: 'skipped', reason: 'lookup_failed', bytes: 0, ms: 0 });
    return empty;
  } finally {
    if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
  }
}

// One member as its own child process. Returns { out, err, ran } and never throws: a spawn
// failure or a timeout is fail-open, exactly as a separate registration would be.
function runMemberChild(m, text, opts) {
  const spawnSync = (opts && opts.spawnSync) || realSpawnSync;
  const dir = (opts && opts.dir) || __dirname;
  const capMs = (opts && opts.caps && opts.caps[m.stem]) || m.capMs;
  let r;
  try {
    r = spawnSync(process.execPath, [path.join(dir, `${m.stem}.js`)], {
      input: text,
      timeout: capMs,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: (opts && opts.env) || process.env,
    });
  } catch (e) {
    return { out: Buffer.alloc(0), err: Buffer.from(`subagent-start-chain: ${m.stem} spawn failed: ${e && e.message ? e.message : e}\n`), ran: false };
  }
  const out = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.alloc(0);
  const err = Buffer.isBuffer(r.stderr) ? r.stderr : Buffer.alloc(0);
  if (r.error && r.error.code === 'ETIMEDOUT') {
    // The member was killed at its own cap: keep the bytes it already produced, drop the rest.
    return { out, err: Buffer.concat([err, Buffer.from(`subagent-start-chain: ${m.stem} timed out after ${capMs}ms\n`)]), ran: true };
  }
  if (r.error) {
    return { out, err: Buffer.concat([err, Buffer.from(`subagent-start-chain: ${m.stem} failed to start: ${r.error.message}\n`)]), ran: true };
  }
  return { out, err, ran: true };
}

function runSubagentStart(stdin, load, memberStems, opts) {
  const loader = load || ((stem) => require(path.join(__dirname, `${stem}.js`)));
  const text = typeof stdin === 'string' ? stdin : '';
  const byStem = new Map(MEMBERS.map((m) => [m.stem, m]));
  const selected = Array.isArray(memberStems) && memberStems.length
    ? memberStems.filter((s) => byStem.has(s)).map((s) => byStem.get(s))
    : MEMBERS;
  const out = [];
  const err = [];
  const held = [];
  for (const m of selected) {
    let r;
    if (m.stem === 'knowledge-start') {
      // In-process (see the member's header): bounded by its own child timeouts.
      r = runKnowledgeStart(text, opts);
      procRowMod.member(m.stem);
    } else if (load) {
      r = capture(() => {
        const mod = loader(m.stem);
        if (!mod || typeof mod.runHook !== 'function') throw new Error(`${m.stem} exports no runHook`);
        return mod.runHook(text);
      }, m.capMs ? { capMs: m.capMs } : undefined);
      if (!r.threw) procRowMod.member(m.stem);
    } else {
      r = runMemberChild(m, text, opts);
      if (r.ran) procRowMod.member(m.stem);
    }
    const ctx = r.out.length ? parsePureContext(r.out) : null;
    if (ctx) held.push({ out: r.out, ...ctx });
    else if (r.out.length) out.push(r.out);
    if (r.err.length) err.push(r.err);
  }
  if (held.length === 1) out.push(held[0].out);
  else if (held.length > 1) {
    const events = [...new Set(held.map((h) => h.event))];
    if (events.length === 1) {
      out.push(Buffer.from(`${JSON.stringify({ hookSpecificOutput: { hookEventName: events[0], additionalContext: held.map((h) => h.text).join('\n') } })}\n`));
    } else for (const h of held) out.push(h.out);
  }
  return { code: 0, out: Buffer.concat(out), err: Buffer.concat(err) };
}

module.exports = { runSubagentStart, MEMBERS, runKnowledgeStart, lastAgentPrompt, findAgentPrompt };

if (require.main === module) {
  const { out, err } = runSubagentStart(readStdin(), undefined, process.argv.slice(2));
  if (out.length) writeAll(1, out);
  if (err.length) writeAll(2, err);
  process.exit(0);
}
