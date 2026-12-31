#!/usr/bin/env node
'use strict';
/**
 * knowledge-start — hands a sub-agent the notes that match its task (Fleet-Task
 * 01MB001WDZ2GFREYMG8AYNV0H9). Never denies, never rewrites input, always exits 0.
 *
 * SubagentStart carries neither the task text nor the dispatching tool_use id, so delivery
 * is deferred to the sub-agent's first tool call (`pre` runs capture, then deliver):
 *   capture  PreToolUse(Agent|Task): keep the task text, keyed by session + tool_use id.
 *   deliver  PreToolUse(any tool, inside a sub-agent): the sub-agent's meta.json names the
 *            tool_use id that started it; look that text up, return additionalContext.
 *            At most once per agent; no exact pairing, no delivery.
 *   close    SubagentStop: record the agents that never got a delivery (a sub-agent that
 *            used no tool gets nothing) and drop their text.
 *
 * Task text is stored 0600 under <state>/knowledge-pending, removed on delivery and swept
 * after PENDING_TTL_MS. It never reaches the record file; <state>/knowledge-lookup.jsonl
 * holds outcome, repo, ticket id and entry ids only.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { stateDir } = require('../scripts/lib/state-dir');

const PENDING_TTL_MS = 2 * 60 * 60 * 1000;
const DONE_TTL_MS = 24 * 60 * 60 * 1000;
const BUDGET_MS = 2000;
const PROMPT_CAP = 200 * 1024;

const safe = (s) => (typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s) ? s : '');
// Named keys only: a hook does not hand the whole environment around.
const stateEnv = () => ({
  AUTOPILOT_STATE_DIR: process.env.AUTOPILOT_STATE_DIR,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  HOME: process.env.HOME,
});
// What engineAudience() and the gateway-host list behind it read. A missing key only
// narrows the audience.
const engineEnv = () => ({
  ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL,
  ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
  ANTHROPIC_BEDROCK_BASE_URL: process.env.ANTHROPIC_BEDROCK_BASE_URL,
  ANTHROPIC_VERTEX_BASE_URL: process.env.ANTHROPIC_VERTEX_BASE_URL,
  ANTHROPIC_FOUNDRY_BASE_URL: process.env.ANTHROPIC_FOUNDRY_BASE_URL,
  AUTOPILOT_CONFIG: process.env.AUTOPILOT_CONFIG,
  AUTOPILOT_CONFIG_FILE: process.env.AUTOPILOT_CONFIG_FILE,
  AUTOPILOT_LOCAL_GATEWAY_HOSTS: process.env.AUTOPILOT_LOCAL_GATEWAY_HOSTS,
});
const dirOf = (name) => path.join(stateDir(stateEnv()), name);
const pendingFile = (session, toolUse) => path.join(dirOf('knowledge-pending'), session, `${toolUse}.json`);

function ticketOf(text) {
  const t = String(text || '');
  const m = /Fleet-Task:\s*([0-9A-HJKMNP-TV-Z]{26})/.exec(t) || /(?<![0-9A-Z])(01[0-9A-HJKMNP-TV-Z]{24})(?![0-9A-Z])/.exec(t);
  return m ? m[1] : null;
}

function record(payload, outcome) {
  try {
    const dir = stateDir(stateEnv());
    fs.mkdirSync(dir, { recursive: true });
    const row = {
      at: new Date().toISOString(), event: payload.hook_event_name,
      session_id: payload.session_id || null, agent_id: payload.agent_id || null,
      agent_type: payload.agent_type || null, repo: null, ticket: null, ...outcome,
    };
    fs.appendFileSync(path.join(dir, 'knowledge-lookup.jsonl'), `${JSON.stringify(row)}\n`);
  } catch { /* best effort: a record must never block a tool call */ }
}

// Remove what is older than its lifetime, then any session directory left empty.
function sweep(name, ttlMs) {
  const root = dirOf(name);
  let sessions;
  try { sessions = fs.readdirSync(root); } catch { return; }
  for (const s of sessions) {
    const dir = path.join(root, s);
    try {
      for (const f of fs.readdirSync(dir)) {
        const file = path.join(dir, f);
        try { if (Date.now() - fs.lstatSync(file).mtimeMs > ttlMs) fs.unlinkSync(file); } catch {}
      }
      fs.rmdirSync(dir); // fails while something is still in it
    } catch {}
  }
}

function capture(payload) {
  if (payload.tool_name !== 'Agent' && payload.tool_name !== 'Task') return;
  const session = safe(payload.session_id);
  const toolUse = safe(payload.tool_use_id);
  const prompt = payload.tool_input && payload.tool_input.prompt;
  sweep('knowledge-pending', PENDING_TTL_MS);
  if (!session || !toolUse || typeof prompt !== 'string' || !prompt.trim()) return;
  const file = pendingFile(session, toolUse);
  // A parallel call may remove the just-made directory while it is still empty.
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, prompt.slice(0, PROMPT_CAP), { mode: 0o600, flag: 'wx' });
      return;
    } catch (e) {
      if (e.code !== 'ENOENT' || attempt >= 3) throw e;
    }
  }
}

// Claim this agent once; false when somebody already did (parallel tool calls).
function claim(session, agent) {
  const file = path.join(dirOf('knowledge-done'), session, agent);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

function readMeta(payload, agent) {
  try {
    const base = String(payload.transcript_path || '').replace(/\.jsonl$/, '');
    const meta = JSON.parse(fs.readFileSync(path.join(base, 'subagents', `agent-${agent}.meta.json`), 'utf8'));
    return safe(meta.toolUseId) ? meta : null;
  } catch {
    return null;
  }
}

// Read the stored task text and drop it. Returns null when there is none (or it expired).
function takePrompt(session, toolUse) {
  const file = pendingFile(session, toolUse);
  let text = null;
  try {
    if (Date.now() - fs.lstatSync(file).mtimeMs <= PENDING_TTL_MS) text = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
  } catch { return text; }
  try { fs.rmdirSync(path.dirname(file)); } catch {}
  return text;
}

function repoOf(cwd) {
  try {
    const r = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: cwd || undefined, encoding: 'utf8', timeout: 500, killSignal: 'SIGKILL',
    });
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

async function deliver(payload) {
  const session = safe(payload.session_id);
  const agent = safe(payload.agent_id);
  if (!session || !agent || !claim(session, agent)) return;
  const started = Date.now();
  const meta = readMeta(payload, agent);
  if (!meta) return record(payload, { result: 'unmatched' });
  const prompt = takePrompt(session, meta.toolUseId);
  if (!prompt) return record(payload, { result: 'no_prompt' });
  sweep('knowledge-pending', PENDING_TTL_MS);
  sweep('knowledge-done', DONE_TTL_MS);

  const repo = repoOf(payload.cwd);
  const ticket = ticketOf(prompt);
  try {
    const { lookup } = require('../scripts/lib/knowledge-attach');
    const { engineAudience } = require('../scripts/lib/knowledge-library');
    const audience = engineAudience({ model: meta.model, env: engineEnv() });
    // The lookup removes what it creates here; the sweep takes what a killed run left.
    const work = path.join(dirOf('knowledge-tmp'), session);
    sweep('knowledge-tmp', PENDING_TTL_MS);
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    const r = await lookup({
      repo, briefBytes: Buffer.from(prompt, 'utf8'), audience, tmpBase: path.join(work, agent),
      // The repo's own output carries no visibility mark: fleet-only.
      script: Boolean(repo) && audience === 'fleet', timeoutMs: BUDGET_MS,
    });
    record(payload, {
      repo, ticket, audience, result: r.result, count: r.count, ids: r.ids,
      script: r.script, library: r.library, ms: Date.now() - started,
      ...(r.reason ? { reason: r.reason } : {}), ...(r.rules ? { rules: r.rules } : {}),
    });
    if (r.result !== 'attached') return;
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: r.text.trim() } })}\n`);
  } catch {
    record(payload, { repo, ticket, result: 'error', ms: Date.now() - started });
  }
}

function close(payload) {
  const session = safe(payload.session_id);
  const agent = safe(payload.agent_id);
  if (!session || !agent || !claim(session, agent)) return;
  const meta = readMeta(payload, agent);
  if (!meta) return record(payload, { result: 'unmatched' });
  const prompt = takePrompt(session, meta.toolUseId);
  return record(payload, prompt
    ? { result: 'no_tool_use', ticket: ticketOf(prompt), repo: repoOf(payload.cwd) }
    : { result: 'no_prompt' });
}

async function main(mode, raw) {
  try {
    const payload = JSON.parse(raw);
    if (mode === 'close') return close(payload);
    if (mode === 'capture' || mode === 'pre') capture(payload);
    if (mode === 'deliver' || mode === 'pre') await deliver(payload);
  } catch { /* fail open: a lookup must never stop a tool call */ }
}

if (require.main === module) {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch {}
  main(process.argv[2], raw).then(() => { process.exitCode = 0; });
}

module.exports = { main, ticketOf, PENDING_TTL_MS };
